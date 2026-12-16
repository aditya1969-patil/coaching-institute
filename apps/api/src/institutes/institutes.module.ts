import { Module } from '@nestjs/common';
import { InstitutesController, InstitutesService } from './institutes';

@Module({ controllers: [InstitutesController], providers: [InstitutesService] })
export class InstitutesModule {}
