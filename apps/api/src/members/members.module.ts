import { Module } from '@nestjs/common';
import { MembersController, MembersService } from './members';

@Module({ controllers: [MembersController], providers: [MembersService] })
export class MembersModule {}
