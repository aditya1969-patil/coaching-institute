import { Module } from '@nestjs/common';
import { AcademicsController, AcademicsService } from './academics';

@Module({ controllers: [AcademicsController], providers: [AcademicsService] })
export class AcademicsModule {}
