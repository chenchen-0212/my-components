import { Module } from '@nestjs/common';
import { QueueModule } from './queue/queue.module.js';
import { LlmModule } from './llm/llm.module.js';
import { AppController } from './app.controller.js'
@Module({
  imports: [QueueModule, LlmModule],
  controllers: [AppController],
  providers: [],
})
export class AppModule {}
