import { Module } from '@nestjs/common';
import { EnquiriesController, EnquiriesService } from './enquiries';

@Module({ controllers: [EnquiriesController], providers: [EnquiriesService] })
export class EnquiriesModule {}
