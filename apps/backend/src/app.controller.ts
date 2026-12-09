import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';

@Controller('test')
export class AppController {
  constructor() {}
  @Get()
  async testGet() {
    return {
      status: 'success',
      msg:'csy frp 内网穿透测试'
    };
  }
}
