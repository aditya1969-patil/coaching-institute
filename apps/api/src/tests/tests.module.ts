import { Module } from '@nestjs/common';
import { TestsController, TestsService } from './tests';

@Module({ controllers: [TestsController], providers: [TestsService] })
export class TestsModule {}
