import { PrismaClient } from '@prisma/client';
import { seedDatabase } from '../src/db/seed.js';

const prisma = new PrismaClient();
seedDatabase(prisma)
  .catch((e) => {
    console.error('Seed error:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
