import { Module } from '@nestjs/common';
import { LearningController, LearningService } from './learning';

@Module({ controllers: [LearningController], providers: [LearningService] })
export class LearningModule {}
