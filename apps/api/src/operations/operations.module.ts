import { Module } from '@nestjs/common';
import { HealthController, OperationsController, OperationsService } from './operations';

@Module({ controllers: [HealthController, OperationsController], providers: [OperationsService] })
export class OperationsModule {}
