import { Module } from '@nestjs/common';
import { AttendanceController, AttendanceService } from './attendance';

@Module({ controllers: [AttendanceController], providers: [AttendanceService] })
export class AttendanceModule {}
