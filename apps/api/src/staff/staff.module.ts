import { Module } from '@nestjs/common';
import { StaffController, StaffService } from './staff';

@Module({ controllers: [StaffController], providers: [StaffService] })
export class StaffModule {}
