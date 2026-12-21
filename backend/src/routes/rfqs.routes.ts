import { Router } from 'express';
import { z } from 'zod';
import multer from 'multer';
import { prisma } from '../lib/prisma.js';
import { Prisma } from '@prisma/client';
import { authenticate } from '../middleware/auth.js';
import { requireRole, requirePageAccess } from '../middleware/rbac.js';
import { captureLocation } from '../middleware/location.js';
import { logActivity } from '../lib/activity.js';
import { emitRfqUpdated } from '../lib/socket.js';
import { storeUploadedFile, deleteUploadedFile, serveUploadedFile } from '../lib/storage.js';
import { notifyManagersOfNewRfq, notifyRepresentativeOfRfqUpdate } from '../services/rfqMailer.service.js';

const router = Router();

const workEnum = z.enum(['COMPLETE_MANUFACTURING', 'MANUFACTURING', 'RE_COVERING', 'RE_GRINDING', 'REPAIR', 'NORMAL', 'OTHERS']);
const requiredWorkSchema = z.union([workEnum, z.array(workEnum)]).transform((v) => (Array.isArray(v) ? v : [v]));
const defaultEnum = <T extends string>(values: readonly [T, ...T[]], fallback: T) =>
  z.preprocess((value) => value == null || value === '' ? fallback : value, z.enum(values));

const rollLocationValues = ['IN_FACTORY', 'AT_FACTORY', 'AT_CUSTOMER', 'NOT_SPECIFIED'] as const;
const normalizeRollLocation = (value: unknown): 'IN_FACTORY' | 'AT_CUSTOMER' | 'NOT_SPECIFIED' => {
  const normalized = String(value ?? '').trim().toUpperCase();
  if (normalized === 'AT_FACTORY') return 'IN_FACTORY';
  if (normalized === 'IN_FACTORY' || normalized === 'AT_CUSTOMER' || normalized === 'NOT_SPECIFIED') {
    return normalized as 'IN_FACTORY' | 'AT_CUSTOMER' | 'NOT_SPECIFIED';
  }
  return 'NOT_SPECIFIED';
};

const itemSchema = z.object({
  description: z.string().min(1).max(5000),
  quantity: z.union([z.string().max(100), z.number()]).optional().nullable(),
  finishingType: defaultEnum(['NORMAL_CYLINDRICAL', 'PARABOLIC_CROWNING', 'GROOVING', 'OTHERS'], 'NORMAL_CYLINDRICAL'),
  finishingTypeOther: z.string().max(300).optional().nullable(),
  requiredWork: z.preprocess((value) => value == null || value === '' ? 'NORMAL' : value, requiredWorkSchema),
  requiredWorkOther: z.string().max(300).optional().nullable(),
  workEnvironment: defaultEnum(['CHEMICALS', 'TEMPERATURE', 'PRESSURE', 'OTHERS', 'NORMAL'], 'NORMAL'),
  workEnvironmentOther: z.string().max(500).optional().nullable(),
  // قياسات الرول (اختيارية)
  rollMaterialId: z.string().optional().nullable(),
  outerDiameter: z.any().optional().nullable(),
  innerDiameter: z.any().optional().nullable(),
  rollLength: z.any().optional().nullable(),
  faceLength: z.any().optional().nullable(),
  totalLength: z.any().optional().nullable(),
  hardnessShore: z.union([z.string().max(100), z.number()]).optional().nullable(),
  notes: z.string().max(5000).optional().nullable(),
  calculatedPrice: z.number().optional().nullable(),
  // تسعير الرول (لكل بند على حدة)
  unitPrice: z.number().nonnegative().optional().nullable(),
  totalPrice: z.number().nonnegative().optional().nullable(),
  // مكان وجود الرول لهذا البند: في المصنع / عند العميل / غير محدد
  rollLocation: z.enum(['IN_FACTORY', 'AT_FACTORY', 'AT_CUSTOMER', 'NOT_SPECIFIED']).optional().nullable().transform((value) => normalizeRollLocation(value)),
});

const rfqSchema = z.object({
  clientName: z.string().min(1).max(200),
  contactName: z.string().max(200).nullish().transform((value) => value ?? ''),
  contactPhone: z.string().max(50).nullish().transform((value) => value ?? ''),
  images: z.any().optional().nullable(),
  imageUrl: z.any().optional().nullable(),
  imageUrls: z.any().optional().nullable(),
  attachments: z.any().optional().nullable(),
  // إسناد الطلب إلى مندوب معيّن (المدير فقط عند الإنشاء/التعديل)
  userId: z.string().optional(),
  items: z.array(itemSchema).min(1).max(50),
  requiredTime: defaultEnum(['TOP_URGENT', 'URGENT', 'NORMAL', 'OTHERS'], 'NORMAL'),
  requiredTimeOther: z.string().max(300).optional().nullable(),
  rollLocation: z.enum(['IN_FACTORY', 'AT_FACTORY', 'AT_CUSTOMER', 'NOT_SPECIFIED']).optional().nullable().transform((value) => normalizeRollLocation(value)),
  workOrderDate: z.string().refine((v) => !Number.isNaN(new Date(`${v}T00:00:00Z`).getTime()), {
    message: 'workOrderDate must be a valid date (YYYY-MM-DD)',
  }), // YYYY-MM-DD — تحقق واضح (400) بدل خطأ 500 عند تاريخ فارغ/تالف
  paymentTerms: defaultEnum(['CASH', 'CREDIT'], 'CASH'),
});

function toDate(s: string) {
  return new Date(`${s}T00:00:00Z`);
}

// تحويل قيمة سعر من إدخال المستخدم إلى رقم صالح (null/'' → undefined)
function toNumPrice(v: unknown): number | undefined {
  if (v == null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

// إجمالي البند = totalPrice إن وُجد، وإلا unitPrice × الكمية
function itemLineTotal(it: { unitPrice?: unknown; totalPrice?: unknown; quantity?: unknown }): number {
  const explicit = toNumPrice(it.totalPrice);
  if (explicit != null) return explicit;
  const unit = toNumPrice(it.unitPrice);
  if (unit == null) return 0;
  const m = String(it.quantity ?? '').match(/\d+(\.\d+)?/);
  const qty = m ? parseFloat(m[0]) : 1;
  return unit * qty;
}

// مجموع أسعار الرولات في الطلب = الإجمالي العام
function rfqTotalAmount(items: Record<string, unknown>[]): number {
  return (items ?? []).reduce((sum, it) => sum + itemLineTotal(it), 0);
}

// التحقق من صحة الإسناد: مندوب موجود فعلاً (المدير فقط يستطيع الإسناد)
async function resolveOwnerId(userId: string | undefined, isManager: boolean, fallback: string): Promise<{ ownerId: string; error?: { status: number; json: unknown } }> {
  if (!isManager || !userId) return { ownerId: fallback };
  const rep = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true } });
  if (!rep || rep.role !== 'REPRESENTATIVE') {
    return { ownerId: fallback, error: { status: 400, json: { error: 'invalid_assignee', message: 'المندوب المحدد غير موجود أو غير صالح' } } };
  }
  return { ownerId: rep.id };
}

async function nextRfqSerial() {
  const rows = await prisma.$queryRaw<{ n: number }[]>`SELECT nextval('public.rfq_number_seq') AS n`;
  const n = rows[0]?.n ?? 1;
  return `RFQ-${String(n).padStart(4, '0')}`;
}

/** تطبيع backward compat: تحويل requiredWork من نص قديم إلى مصفوفة */
function normalizeRequiredWork(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === 'string' && v) return [v];
  return ['NORMAL'];
}

// تضمين موحّد لردود طلبات التسعير (يشمل تعليقات الإدارة مع كاتبها)
const rfqInclude = Prisma.validator<Prisma.RfqInclude>()({
  user: { select: { id: true, name: true, phone: true } },
  documents: { select: { id: true, fileName: true, mimeType: true, size: true, createdAt: true, uploadedBy: true } },
  comments: {
    include: { author: { select: { id: true, name: true, role: true } } },
    orderBy: { createdAt: 'asc' },
  },
});

const rfqCreateInclude = Prisma.validator<Prisma.RfqInclude>()({
  ...rfqInclude,
  user: { select: { id: true, name: true, phone: true, email: true, isActive: true } },
});

type RfqNotificationOwner = {
  id: string;
  serialNumber: string;
  user: { email: string | null; isActive: boolean };
};

function logRfqNotification(
  eventType: string,
  rfq: RfqNotificationOwner,
  action: 'invoke' | 'skip',
  reason?: string,
): void {
  console.info('[rfq-notification]', {
    eventType,
    rfqId: rfq.id,
    serialNumber: rfq.serialNumber,
    action,
    reason,
    recipientEmailPresent: Boolean(rfq.user.email?.trim()),
    representativeIsActive: rfq.user.isActive,
  });
}

const commentSchema = z.object({ text: z.string().min(1).max(2000) });

// قائمة طلبات التسعير: المندوب يرى طلباته، المدير يرى الكل مع فلاتر repId/date
router.get(
  '/',
  authenticate,
  requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER', 'REPRESENTATIVE'),
  requirePageAccess('PAGE_RFQS_ACCESS'),
  async (req, res) => {
    const isManager = req.user.role !== 'REPRESENTATIVE';
    const repId = req.query.repId as string | undefined;
    const date = req.query.date as string | undefined;
    const pricingStatus = req.query.pricingStatus as string | undefined;

    const where: Record<string, unknown> = {};
    if (isManager) {
      if (repId) where.userId = repId;
    } else {
      where.userId = req.user.id;
    }
    if (pricingStatus === 'PRICED' || pricingStatus === 'UNPRICED' || pricingStatus === 'APPROVED') where.pricingStatus = pricingStatus;
    if (date) {
      const day = toDate(date);
      const next = new Date(day);
      next.setUTCDate(next.getUTCDate() + 1);
      where.createdAt = { gte: day, lt: next };
    }

    let rfqs;
    let rfq: Awaited<ReturnType<typeof prisma.rfq.create>> | null = null;
    try {
      rfqs = await prisma.rfq.findMany({
        where,
        select: {
          id: true,
          serialNumber: true,
          userId: true,
          clientName: true,
          contactName: true,
          contactPhone: true,
          requiredTime: true,
          requiredTimeOther: true,
          rollLocation: true,
          workOrderDate: true,
          paymentTerms: true,
          price: true,
          totalAmount: true,
          currency: true,
          pricingStatus: true,
          createdAt: true,
          user: { select: { id: true, name: true, phone: true } },
        },
        orderBy: { createdAt: 'desc' },
      });
    } catch (error) {
      console.error('[rfq] findMany failed while listing RFQs; returning empty list to keep API alive.', { error, where });
      return res.json([]);
    }
    res.json(rfqs);
  },
);

// إنشاء طلب تسعير من المندوب
router.post(
  '/',
  authenticate,
  requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER', 'REPRESENTATIVE', 'CUSTOMER'),
  captureLocation('GENERIC_ACTION'),
  async (req, res) => {
    const parsed = rfqSchema.safeParse(req.body);
    if (!parsed.success) {
      const formatted = parsed.error.format();
      const issue = parsed.error.issues[0];
      const field = issue?.path.map(String).join('.') || 'بيانات الطلب';
      console.error('[rfq] POST validation failed:', formatted);
      return res.status(400).json({
        error: 'invalid_input',
        field,
        message: `يرجى التحقق من الحقل «${field}»: ${issue?.message ?? 'قيمة غير صالحة'}`,
        details: formatted,
      });
    }

    let rfq: Prisma.RfqGetPayload<{ include: typeof rfqCreateInclude }> | null = null;
    try {
    const isCustomer = req.user.role === 'CUSTOMER';
    let customer: { assignedSalespersonId: string | null; name: string; companyName: string | null; contactPerson: string | null; phone: string } | null = null;
    let resolved: Awaited<ReturnType<typeof resolveOwnerId>>;
    if (isCustomer) {
      customer = await prisma.user.findUnique({
        where: { id: req.user.id },
        select: { assignedSalespersonId: true, name: true, companyName: true, contactPerson: true, phone: true },
      });
      const assigned = customer?.assignedSalespersonId
        ? await prisma.user.findUnique({ where: { id: customer.assignedSalespersonId }, select: { id: true, role: true } })
        : null;
      if (!assigned || assigned.role !== 'REPRESENTATIVE') {
        return res.status(400).json({ error: 'salesperson_not_assigned', message: 'لا يوجد مندوب مبيعات مختص مرتبط بهذا الحساب' });
      }
      resolved = { ownerId: assigned.id };
    } else {
      const isManager = req.user.role !== 'REPRESENTATIVE';
      resolved = await resolveOwnerId(parsed.data.userId, isManager, req.user.id);
    }
    if (resolved.error) {
      return res.status(resolved.error.status).json(resolved.error.json);
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const serialNumber = await nextRfqSerial();
      try {
        rfq = await prisma.rfq.create({
          data: {
            serialNumber,
        userId: resolved.ownerId,
        clientName: isCustomer ? customer?.companyName || customer?.name || req.user.name : parsed.data.clientName,
        contactName: isCustomer ? customer?.contactPerson || customer?.name || req.user.name : parsed.data.contactName,
        contactPhone: isCustomer ? customer?.phone ?? '' : parsed.data.contactPhone,
        items: parsed.data.items.map((i) => ({
          description: i.description,
          quantity: i.quantity == null ? '' : String(i.quantity),
          finishingType: i.finishingType,
          finishingTypeOther: i.finishingTypeOther ?? '',
          requiredWork: i.requiredWork,
          requiredWorkOther: i.requiredWorkOther ?? '',
          workEnvironment: i.workEnvironment,
          workEnvironmentOther: i.workEnvironmentOther ?? '',
          rollLocation: i.rollLocation ?? 'NOT_SPECIFIED',
          ...(i.rollMaterialId ? { rollMaterialId: i.rollMaterialId, calculatedPrice: i.calculatedPrice } : {}),
          ...(i.outerDiameter != null ? { outerDiameter: i.outerDiameter } : {}),
          ...(i.innerDiameter != null ? { innerDiameter: i.innerDiameter } : {}),
          ...(i.rollLength != null ? { rollLength: i.rollLength } : {}),
          ...(i.faceLength != null ? { faceLength: i.faceLength } : {}),
          ...(i.totalLength != null ? { totalLength: i.totalLength } : {}),
          ...(i.hardnessShore != null ? { hardnessShore: i.hardnessShore } : {}),
          ...(i.notes != null ? { notes: i.notes } : {}),
          ...(i.unitPrice != null || i.totalPrice != null ? { unitPrice: i.unitPrice, totalPrice: i.totalPrice } : {}),
        })),
        requiredTime: parsed.data.requiredTime,
        requiredTimeOther: parsed.data.requiredTimeOther ?? null,
        rollLocation: normalizeRollLocation(parsed.data.rollLocation ?? 'NOT_SPECIFIED'),
        workOrderDate: toDate(parsed.data.workOrderDate),
            paymentTerms: parsed.data.paymentTerms,
          },
          include: rfqCreateInclude,
        });
        break;
      } catch (error) {
        const prismaError = error as { code?: string; meta?: { target?: unknown } };
        const target = String(prismaError.meta?.target ?? '');
        const serialCollision = prismaError.code === 'P2002' && (!target || target.includes('serialNumber'));
        if (serialCollision && attempt < 4) continue;
        if (serialCollision) {
          return res.status(503).json({ error: 'serial_number_conflict', message: 'تعذر إنشاء رقم طلب فريد، يرجى المحاولة مرة أخرى' });
        }
        throw error;
      }
    }
    if (!rfq) return res.status(503).json({ error: 'serial_number_conflict', message: 'تعذر إنشاء رقم طلب فريد، يرجى المحاولة مرة أخرى' });
    } catch (error) {
      const prismaError = error as { code?: string };
      const schemaOutdated = prismaError.code === 'P2021' || prismaError.code === 'P2022';
      console.error('[rfq] submission failed:', error);
      return res.status(503).json({
        error: schemaOutdated ? 'database_schema_outdated' : 'rfq_submission_failed',
        message: schemaOutdated
          ? 'قاعدة البيانات تحتاج إلى تحديث. يرجى التواصل مع الدعم.'
          : 'تعذر حفظ طلب التسعير حالياً. يرجى المحاولة مرة أخرى أو التواصل مع الدعم.',
      });
    }

    try {
      await logActivity(req.user.id, 'rfq.create', { rfqId: rfq.id, clientName: rfq.clientName }, req.user.name);
    } catch (error) {
      console.warn('[rfq] submitted but activity logging failed:', error);
    }
    if (req.user.role === 'REPRESENTATIVE') {
      logRfqNotification('new-rfq', rfq, 'invoke');
      notifyManagersOfNewRfq({
        rfqId: rfq.id,
        serialNumber: rfq.serialNumber,
        representativeName: rfq.user.name,
        representativeEmail: rfq.user.email,
        representativeIsActive: rfq.user.isActive,
        clientName: rfq.clientName,
      });
    } else {
      console.info('[rfq-notification]', {
        eventType: 'new-rfq',
        rfqId: rfq.id,
        serialNumber: rfq.serialNumber,
        action: 'skip',
        reason: 'creator_is_not_representative',
      });
    }
    res.status(201).json({
      ...rfq,
      user: { id: rfq.user.id, name: rfq.user.name, phone: rfq.user.phone },
    });
  },
);

// تفاصيل طلب تسعير (صاحبه أو الإدارة)
router.get('/:id', authenticate, requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER', 'REPRESENTATIVE'), async (req, res) => {
  const isManager = req.user.role !== 'REPRESENTATIVE';
  const rfq = await prisma.rfq.findFirst({
    where: isManager ? { id: String(req.params.id) } : { id: String(req.params.id), userId: req.user.id },
    include: rfqInclude,
  });
  if (!rfq) return res.status(404).json({ error: 'not_found' });
  // backward compat: normalize requiredWork
  const normalized = {
    ...rfq,
    items: Array.isArray(rfq.items)
      ? (rfq.items as Record<string, unknown>[]).map((it) => ({
          ...it,
          requiredWork: normalizeRequiredWork(it.requiredWork),
        }))
      : rfq.items,
  };
  res.json(normalized);
});

// حذف طلب تسعير (صاحبه أو الإدارة)
router.delete('/:id', authenticate, requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER', 'REPRESENTATIVE'), async (req, res) => {
  const isManager = req.user.role !== 'REPRESENTATIVE';
  const rfq = await prisma.rfq.findFirst({
    where: isManager ? { id: String(req.params.id) } : { id: String(req.params.id), userId: req.user.id },
  });
  if (!rfq) return res.status(404).json({ error: 'not_found' });

  await prisma.rfq.delete({ where: { id: rfq.id } });
  await logActivity(req.user.id, 'rfq.delete', { rfqId: rfq.id }, req.user.name);
  res.json({ ok: true });
});

// تعديل طلب تسعير (PUT /:id) — يسمح للمندوب والمدير بتعديل البيانات الأساسية
router.put(
  '/:id',
  authenticate,
  requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER', 'REPRESENTATIVE'),
  async (req, res) => {
    const isManager = req.user.role !== 'REPRESENTATIVE';
    const rfq = await prisma.rfq.findFirst({
      where: isManager ? { id: String(req.params.id) } : { id: String(req.params.id), userId: req.user.id },
    });
    if (!rfq) return res.status(404).json({ error: 'not_found' });

    const parsed = rfqSchema.partial().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_input', details: parsed.error.flatten() });
    const d = parsed.data;

    const updateData: Prisma.RfqUpdateInput = {};
    if (d.userId && isManager) {
      const resolved = await resolveOwnerId(d.userId, true, rfq.userId);
      if (resolved.error) {
        return res.status(resolved.error.status).json(resolved.error.json);
      }
      updateData.user = { connect: { id: resolved.ownerId } };
    }
    if (d.clientName != null) updateData.clientName = d.clientName;
    if (d.contactName != null) updateData.contactName = d.contactName;
    if (d.contactPhone != null) updateData.contactPhone = d.contactPhone;
    if (d.items != null) {
      updateData.items = d.items.map((i) => ({
        description: i.description,
        quantity: i.quantity == null ? '' : String(i.quantity),
        finishingType: i.finishingType,
        finishingTypeOther: i.finishingTypeOther ?? '',
        requiredWork: Array.isArray(i.requiredWork) ? i.requiredWork : [i.requiredWork],
        requiredWorkOther: i.requiredWorkOther ?? '',
        workEnvironment: i.workEnvironment,
        workEnvironmentOther: i.workEnvironmentOther ?? '',
        rollLocation: i.rollLocation ?? 'NOT_SPECIFIED',
        ...(i.rollMaterialId ? { rollMaterialId: i.rollMaterialId, outerDiameter: i.outerDiameter, innerDiameter: i.innerDiameter, rollLength: i.rollLength, calculatedPrice: i.calculatedPrice } : {}),
        ...(i.unitPrice != null || i.totalPrice != null ? { unitPrice: i.unitPrice, totalPrice: i.totalPrice } : {}),
      }));
    }
    if (d.requiredTime != null) updateData.requiredTime = d.requiredTime;
    if (d.requiredTimeOther != null) updateData.requiredTimeOther = d.requiredTimeOther;
    if (d.rollLocation != null) updateData.rollLocation = normalizeRollLocation(d.rollLocation);
    if (d.workOrderDate != null) updateData.workOrderDate = toDate(d.workOrderDate);
    if (d.paymentTerms != null) updateData.paymentTerms = d.paymentTerms;

    // أي تعديل يعيد ضبط حالة التسعير والاعتماد
    updateData.pricingStatus = 'UNPRICED';
    updateData.price = null;
    updateData.pricedAt = null;
    updateData.approvedAt = null;
    updateData.approvedBy = null;

    const updated = await prisma.rfq.update({
      where: { id: rfq.id },
      data: updateData,
      include: rfqInclude,
    });
    await logActivity(req.user.id, 'rfq.update', { rfqId: rfq.id, clientName: rfq.clientName }, req.user.name);
    res.json(updated);
  },
);

// تسعير طلب من المدير (PATCH /:id/price) — إرسال price = null/فارغ لإلغاء التسعير
// أو إرسال items = أسعار الرولات لكل بند (تسعير كل رول على حدة) فيُحتسب السعر الإجمالي تلقائياً
const itemPriceSchema = z.object({
  unitPrice: z.union([z.number(), z.string()]).optional().nullable(),
  totalPrice: z.union([z.number(), z.string()]).optional().nullable(),
});

const priceSchema = z.object({
  price: z.union([z.number(), z.string()]).optional().nullable(),
  currency: z.string().max(10).optional(),
  pricingNotes: z.string().max(500).optional().nullable(),
  items: z.array(itemPriceSchema).max(50).optional(),
});

router.patch(
  '/:id/price',
  authenticate,
  requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER'),
  async (req, res) => {
    const parsed = priceSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_input', details: parsed.error.flatten() });

    const rfq = await prisma.rfq.findFirst({
      where: { id: String(req.params.id) },
      include: { user: { select: { email: true, isActive: true } } },
    });
    if (!rfq) return res.status(404).json({ error: 'not_found' });

    const currency = parsed.data.currency;
    const pricingNotes = parsed.data.pricingNotes;
    const approveReset = { approvedAt: null, approvedBy: null };

    // وضع تسعير الرولات: تحديث سعر كل بند وحساب الإجمالي العام
    if (Array.isArray(parsed.data.items) && parsed.data.items.length > 0) {
      const existingItems = Array.isArray(rfq.items) ? (rfq.items as Record<string, unknown>[]) : [];
      const merged = existingItems.map((it, i) => {
        const entry = parsed.data.items![i];
        if (!entry) return { ...it };
        const next = { ...it };
        const unit = toNumPrice(entry.unitPrice);
        const total = toNumPrice(entry.totalPrice);
        if (unit != null) next.unitPrice = unit;
        else delete next.unitPrice;
        if (total != null) next.totalPrice = total;
        else delete next.totalPrice;
        return next;
      });
      const totalAmount = rfqTotalAmount(merged);
      const hasTotal = totalAmount > 0;

      const data: Prisma.RfqUpdateInput = {
        items: merged as Prisma.InputJsonValue,
        totalAmount: hasTotal ? new Prisma.Decimal(totalAmount.toFixed(2)) : null,
        price: hasTotal ? new Prisma.Decimal(totalAmount.toFixed(2)) : null,
        pricingStatus: hasTotal ? 'PRICED' : 'UNPRICED',
        pricedAt: hasTotal ? new Date() : null,
        ...approveReset,
      };
      if (currency != null) data.currency = currency;
      if (pricingNotes != null) data.pricingNotes = pricingNotes;

      const updated = await prisma.rfq.update({
        where: { id: rfq.id },
        data,
        include: rfqInclude,
      });
      const shouldNotify = hasTotal && (
        rfq.pricingStatus !== 'PRICED'
        || Number(rfq.price) !== Number(totalAmount.toFixed(2))
        || (currency != null && currency !== rfq.currency)
      );
      if (shouldNotify) {
        logRfqNotification('rfq-pricing', rfq, 'invoke');
        notifyRepresentativeOfRfqUpdate({
          rfqId: rfq.id,
          serialNumber: rfq.serialNumber,
          representativeEmail: rfq.user.email,
          representativeIsActive: rfq.user.isActive,
          updateType: 'pricing',
          value: updated.price?.toString() ?? updated.totalAmount?.toString() ?? '',
          currency: updated.currency,
          eventId: updated.updatedAt.toISOString(),
        });
      } else {
        logRfqNotification('rfq-pricing', rfq, 'skip', hasTotal ? 'price_unchanged' : 'no_price_set');
      }
      await logActivity(req.user.id, 'rfq.price', { rfqId: rfq.id, clientName: rfq.clientName, price: updated.price?.toString() ?? null, totalAmount: updated.totalAmount?.toString() ?? null }, req.user.name);
      return res.json(updated);
    }

    // وضع السعر اليدوي (القديم): سعر إجمالي واحد للطلب
    const price = parsed.data.price;
    const hasPrice = price != null && String(price).trim() !== '';
    const data: Prisma.RfqUpdateInput = {
      price: hasPrice ? new Prisma.Decimal(String(price)) : null,
      totalAmount: hasPrice ? new Prisma.Decimal(String(price)) : null,
      pricingStatus: hasPrice ? 'PRICED' : 'UNPRICED',
      pricedAt: hasPrice ? new Date() : null,
      // أي تغيير في التسعير يلغي الاعتماد السابق (يُعاد الاعتماد بعد التعديل)
      approvedAt: null,
      approvedBy: null,
    };
    if (currency != null) data.currency = currency;
    if (pricingNotes != null) data.pricingNotes = pricingNotes;

    const updated = await prisma.rfq.update({
      where: { id: rfq.id },
      data,
      include: rfqInclude,
    });
    const shouldNotify = hasPrice && (
      rfq.pricingStatus !== 'PRICED'
      || Number(rfq.price) !== Number(String(price))
      || (currency != null && currency !== rfq.currency)
    );
    if (shouldNotify) {
      logRfqNotification('rfq-pricing', rfq, 'invoke');
      notifyRepresentativeOfRfqUpdate({
        rfqId: rfq.id,
        serialNumber: rfq.serialNumber,
        representativeEmail: rfq.user.email,
        representativeIsActive: rfq.user.isActive,
        updateType: 'pricing',
        value: updated.price?.toString() ?? '',
        currency: updated.currency,
        eventId: updated.updatedAt.toISOString(),
      });
    } else {
      logRfqNotification('rfq-pricing', rfq, 'skip', hasPrice ? 'price_unchanged' : 'no_price_set');
    }
    await logActivity(req.user.id, 'rfq.price', { rfqId: rfq.id, clientName: rfq.clientName, price: updated.price?.toString() ?? null }, req.user.name);
    res.json(updated);
  },
);

// تعيين مكان الرول (المدير فقط): في المصنع أو عند العميل — دون المساس بحالة التسعير
const rollLocationSchema = z.object({ rollLocation: z.enum(['IN_FACTORY', 'AT_FACTORY', 'AT_CUSTOMER', 'NOT_SPECIFIED']).transform((value) => normalizeRollLocation(value)) });

router.patch(
  '/:id/roll-location',
  authenticate,
  requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER'),
  async (req, res) => {
    const parsed = rollLocationSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_input', details: parsed.error.flatten() });

    const rfq = await prisma.rfq.findFirst({ where: { id: String(req.params.id) } });
    if (!rfq) return res.status(404).json({ error: 'not_found' });

    const updated = await prisma.rfq.update({
      where: { id: rfq.id },
      data: { rollLocation: parsed.data.rollLocation },
      include: rfqInclude,
    });
    await logActivity(req.user.id, 'rfq.roll-location', { rfqId: rfq.id, clientName: rfq.clientName, rollLocation: updated.rollLocation }, req.user.name);
    // بث فوري للمندوب صاحب الطلب حتى تظهر مكان الرول في واجهته لحظياً
    emitRfqUpdated(rfq.userId, updated);
    res.json(updated);
  },
);

// اعتماد عرض السعر (المدير فقط): الطلب المسعّر PRICED يصبح APPROVED
router.post(
  '/:id/approve',
  authenticate,
  requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER'),
  async (req, res) => {
    const rfq = await prisma.rfq.findFirst({ where: { id: String(req.params.id) } });
    if (!rfq) return res.status(404).json({ error: 'not_found' });

    // اعتماد مكرر — إرجاع الحالة الحالية دون تغيير
    if (rfq.pricingStatus === 'APPROVED') return res.json(rfq);

    // الاعتماد متاح فقط للطلبات المسعّرة فعلياً
    if (rfq.pricingStatus !== 'PRICED' || rfq.price == null) {
      return res.status(400).json({ error: 'not_priced' });
    }

    const updated = await prisma.rfq.update({
      where: { id: rfq.id },
      data: {
        pricingStatus: 'APPROVED',
        approvedAt: new Date(),
        approvedBy: req.user.name,
      },
      include: rfqInclude,
    });
    await logActivity(req.user.id, 'rfq.approve', { rfqId: rfq.id, clientName: rfq.clientName, serialNumber: rfq.serialNumber }, req.user.name);
    // بث فوري للمندوب صاحب الطلب حتى يعرض لوحته الحالة "معتمد" دون انتظار تحديث
    emitRfqUpdated(rfq.userId, updated);
    res.json(updated);
  },
);

// ======================= تعليقات الإدارة على طلبات التسعير =======================

// إضافة تعليق على طلب تسعير (الإدارة فقط)، ويُبث فوراً للمندوب صاحب الطلب
router.post(
  '/:id/comments',
  authenticate,
  requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER'),
  async (req, res) => {
    const parsed = commentSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_input', details: parsed.error.flatten() });
    const text = parsed.data.text.trim();
    if (!text) return res.status(400).json({ error: 'invalid_input' });

    const rfq = await prisma.rfq.findFirst({
      where: { id: String(req.params.id) },
      select: {
        id: true,
        userId: true,
        serialNumber: true,
        user: { select: { email: true, isActive: true } },
      },
    });
    if (!rfq) return res.status(404).json({ error: 'not_found' });

    const comment = await prisma.rfqComment.create({
      data: { rfqId: rfq.id, authorId: req.user.id, text },
      include: { author: { select: { id: true, name: true, role: true } } },
    });
    logRfqNotification('rfq-reply', rfq, 'invoke');
    notifyRepresentativeOfRfqUpdate({
      rfqId: rfq.id,
      serialNumber: rfq.serialNumber,
      representativeEmail: rfq.user.email,
      representativeIsActive: rfq.user.isActive,
      updateType: 'reply',
      value: comment.text,
      eventId: comment.id,
    });

    // بث الطلب المحدّث كاملاً حتى يتحدّث عرض المندوب لحظياً (المتطلب: تحديث/إضافة التعليقات)
    const updated = await prisma.rfq.findUnique({ where: { id: rfq.id }, include: rfqInclude });
    if (updated) emitRfqUpdated(updated.userId, updated);

    await logActivity(req.user.id, 'rfq.comment.add', { rfqId: rfq.id, commentId: comment.id }, req.user.name);
    res.status(201).json(comment);
  },
);

// تعديل تعليق (صاحبه فقط)
router.patch(
  '/:id/comments/:commentId',
  authenticate,
  requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER'),
  async (req, res) => {
    const parsed = commentSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_input', details: parsed.error.flatten() });

    const comment = await prisma.rfqComment.findFirst({
      where: { id: String(req.params.commentId), rfqId: String(req.params.id) },
    });
    if (!comment) return res.status(404).json({ error: 'not_found' });
    if (comment.authorId !== req.user.id) return res.status(403).json({ error: 'forbidden' });

    const text = parsed.data.text.trim();
    if (!text) return res.status(400).json({ error: 'invalid_input' });

    const updatedComment = await prisma.rfqComment.update({
      where: { id: comment.id },
      data: { text },
      include: { author: { select: { id: true, name: true, role: true } } },
    });

    const updated = await prisma.rfq.findUnique({ where: { id: comment.rfqId }, include: rfqInclude });
    if (updated) emitRfqUpdated(updated.userId, updated);

    await logActivity(req.user.id, 'rfq.comment.update', { rfqId: comment.rfqId, commentId: comment.id }, req.user.name);
    res.json(updatedComment);
  },
);

// حذف تعليق (صاحبه فقط)
router.delete(
  '/:id/comments/:commentId',
  authenticate,
  requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER'),
  async (req, res) => {
    const comment = await prisma.rfqComment.findFirst({
      where: { id: String(req.params.commentId), rfqId: String(req.params.id) },
    });
    if (!comment) return res.status(404).json({ error: 'not_found' });
    if (comment.authorId !== req.user.id) return res.status(403).json({ error: 'forbidden' });

    await prisma.rfqComment.delete({ where: { id: comment.id } });

    const updated = await prisma.rfq.findUnique({ where: { id: comment.rfqId }, include: rfqInclude });
    if (updated) emitRfqUpdated(updated.userId, updated);

    await logActivity(req.user.id, 'rfq.comment.delete', { rfqId: comment.rfqId, commentId: comment.id }, req.user.name);
    res.json({ ok: true, id: comment.id });
  },
);

// ======================= رفع وعرض صور المرفق (متعددة) =======================
// التخزين في قاعدة البيانات (Neon) بدل قرص Render المؤقت

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) return cb(new Error('only_images'));
    cb(null, true);
  },
});

// POST /api/rfqs/:id/image  (field name: 'images') — يدعم رفع صورة واحدة أو أكثر
router.post(
  '/:id/image',
  authenticate,
  requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER', 'REPRESENTATIVE'),
  captureLocation('ATTACHMENT_UPLOAD'),
  upload.array('images', 10),
  async (req, res) => {
    const files = req.files as Express.Multer.File[] | undefined;
    if (!files || files.length === 0) return res.status(400).json({ error: 'missing_file' });
    const isManager = req.user.role !== 'REPRESENTATIVE';
    const rfq = await prisma.rfq.findFirst({
      where: isManager ? { id: String(req.params.id) } : { id: String(req.params.id), userId: req.user.id },
    });
    if (!rfq) return res.status(404).json({ error: 'not_found' });

    const existingUrls: string[] = Array.isArray(rfq.imageUrls)
      ? (rfq.imageUrls as string[])
      : rfq.imageUrl
        ? [rfq.imageUrl]
        : [];
    const newUrls: string[] = [];
    for (const f of files) {
      newUrls.push(await storeUploadedFile({ data: f.buffer, mimeType: f.mimetype, fileName: f.originalname }));
    }
    const merged = [...existingUrls, ...newUrls].slice(0, 10);

    const updated = await prisma.rfq.update({
      where: { id: rfq.id },
      data: { imageUrls: merged },
      include: rfqInclude,
    });
    await logActivity(req.user.id, 'rfq.image', { rfqId: rfq.id, clientName: rfq.clientName, count: files.length }, req.user.name);
    res.json(updated);
  },
);

// DELETE /api/rfqs/:id/image/:index — حذف صورة من المصفوفة
router.delete(
  '/:id/image/:index',
  authenticate,
  requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER', 'REPRESENTATIVE'),
  async (req, res) => {
    const isManager = req.user.role !== 'REPRESENTATIVE';
    const rfq = await prisma.rfq.findFirst({
      where: isManager ? { id: String(req.params.id) } : { id: String(req.params.id), userId: req.user.id },
    });
    if (!rfq) return res.status(404).json({ error: 'not_found' });

    const urls: string[] = Array.isArray(rfq.imageUrls)
      ? (rfq.imageUrls as string[])
      : rfq.imageUrl
        ? [rfq.imageUrl]
        : [];
    const idx = parseInt(String(req.params.index), 10);
    if (idx < 0 || idx >= urls.length) return res.status(400).json({ error: 'invalid_index' });

    const removed = urls.splice(idx, 1);
    await deleteUploadedFile(removed[0]);

    const updated = await prisma.rfq.update({
      where: { id: rfq.id },
      data: { imageUrls: urls.length > 0 ? urls : Prisma.JsonNull },
      include: rfqInclude,
    });
    res.json(updated);
  },
);

// GET /api/rfqs/:id/image — الصورة الأولى (للتوافق)
router.get(
  '/:id/image',
  authenticate,
  requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER', 'REPRESENTATIVE'),
  async (req, res) => {
    const isManager = req.user.role !== 'REPRESENTATIVE';
    const rfq = await prisma.rfq.findFirst({
      where: isManager ? { id: String(req.params.id) } : { id: String(req.params.id), userId: req.user.id },
    });
    if (!rfq) return res.status(404).json({ error: 'not_found' });

    const urls: string[] = Array.isArray(rfq.imageUrls)
      ? (rfq.imageUrls as string[])
      : rfq.imageUrl
        ? [rfq.imageUrl]
        : [];
    if (urls.length === 0) return res.status(404).json({ error: 'not_found' });

    await serveUploadedFile(res, urls[0]);
  },
);

// GET /api/rfqs/:id/image/:index — صورة محددة حسب الفهرس
router.get(
  '/:id/image/:index',
  authenticate,
  requireRole('SALES_MANAGER', 'DEPUTY_SALES_MANAGER', 'REPRESENTATIVE'),
  async (req, res) => {
    const isManager = req.user.role !== 'REPRESENTATIVE';
    const rfq = await prisma.rfq.findFirst({
      where: isManager ? { id: String(req.params.id) } : { id: String(req.params.id), userId: req.user.id },
    });
    if (!rfq) return res.status(404).json({ error: 'not_found' });

    const urls: string[] = Array.isArray(rfq.imageUrls)
      ? (rfq.imageUrls as string[])
      : rfq.imageUrl
        ? [rfq.imageUrl]
        : [];
    if (urls.length === 0) return res.status(404).json({ error: 'not_found' });

    const idx = parseInt(String(req.params.index), 10);
    const filename = urls[idx];
    if (!filename) return res.status(404).json({ error: 'not_found' });

    await serveUploadedFile(res, filename);
  },
);

export const rfqsRouter = router;
