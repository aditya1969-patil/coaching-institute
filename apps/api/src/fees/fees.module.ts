import { Module } from '@nestjs/common';
import { BillingController, BillingService, FeesController, FeesService } from './fees';

@Module({ controllers: [FeesController, BillingController], providers: [FeesService, BillingService] })
export class FeesModule {}
