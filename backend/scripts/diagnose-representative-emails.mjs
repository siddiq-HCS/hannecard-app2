import 'dotenv/config';

if (!process.env.DATABASE_URL) {
  console.error('[rfq-diagnostics] DATABASE_URL is required.');
  process.exitCode = 1;
} else {
  const [{ PrismaPg }, { PrismaClient }] = await Promise.all([
    import('@prisma/adapter-pg'),
    import('@prisma/client'),
  ]);
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  });

  try {
    const representatives = await prisma.user.findMany({
      where: { role: 'REPRESENTATIVE' },
      select: { id: true, email: true, isActive: true },
      orderBy: { id: 'asc' },
    });
    const rows = representatives.map((representative) => ({
      ...representative,
      emailValid: typeof representative.email === 'string'
        && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(representative.email.trim()),
    }));

    console.table(rows);
    console.info(`[rfq-diagnostics] Listed ${rows.length} representative account(s).`);
  } catch (error) {
    console.error('[rfq-diagnostics] Failed to query representatives.', error);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}
