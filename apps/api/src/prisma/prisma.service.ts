import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '../generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    const connectionString = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/coaching';
    super({ adapter: new PrismaPg({ connectionString }) });
  }
  async onModuleInit() {
    try {
      await this.$connect();
    } catch {
      // Allow boot (health/docs) even if DB is briefly unavailable; queries will surface errors.
    }
  }
  async onModuleDestroy() {
    await this.$disconnect();
  }
}
