import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { JOB_SOURCE_VALUES, type BridgeJob } from './job.types';
import { CreateJobDto } from './dto/create-job.dto';
import { JobCallbackDto } from './dto/job-callback.dto';
import { ListJobsDto } from './dto/list-jobs.dto';
import { JobsService, type RequestLookup } from './jobs.service';
import { ApiTokenGuard } from './api-token.guard';
import { CallbackAuthGuard } from './callback-auth.guard';
import { JsonContentTypeGuard } from './json-content-type.guard';

@Controller('jobs')
export class JobsController {
  constructor(private readonly jobsService: JobsService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @UseGuards(ApiTokenGuard, JsonContentTypeGuard)
  async createJob(@Body() body: CreateJobDto): Promise<{ jobId: string; status: string }> {
    const job = await this.jobsService.createJob(body);
    return {
      jobId: job.id,
      status: job.status,
    };
  }

  listJobs(query: ListJobsDto): Promise<BridgeJob[]>;
  listJobs(query: ListJobsDto, request: Request): Promise<BridgeJob[] | RequestLookup>;
  @Get()
  @UseGuards(ApiTokenGuard)
  async listJobs(@Query() query: ListJobsDto, @Req() request?: Request) {
    const ids = request?.headersDistinct['x-omx-reconcile-request-id'];
    const sources = request?.headersDistinct['x-omx-reconcile-source'];
    if (!ids && !sources) return this.jobsService.listJobs(query.status);
    if (query.status !== undefined || ids?.length !== 1 || !ids[0] || ids[0].length > 200) {
      throw new BadRequestException('Reconciliation requires one request ID of up to 200 characters and no status filter');
    }
    const rawSource = sources?.[0];
    const source = rawSource === 'synapse' ? 'channel' : JOB_SOURCE_VALUES.find(value => value === rawSource);
    if (sources && (sources.length !== 1 || !source)) throw new BadRequestException('Invalid reconciliation source');
    return this.jobsService.lookupRequest(ids[0], source);
  }

  @Get('stats')
  @UseGuards(ApiTokenGuard)
  async getStats() {
    return this.jobsService.getStats();
  }

  @Get(':id/session')
  @UseGuards(ApiTokenGuard)
  async getJobSession(@Param('id') id: string) {
    return this.jobsService.getJobSessionOrThrow(id);
  }

  @Get(':id')
  @UseGuards(ApiTokenGuard)
  async getJob(@Param('id') id: string) {
    return this.jobsService.getJobOrThrow(id);
  }

  @Post(':id/callback')
  @UseGuards(JsonContentTypeGuard, CallbackAuthGuard)
  async handleJobCallback(@Param('id') id: string, @Body() body: JobCallbackDto) {
    return this.jobsService.completeJobFromCallback(id, body);
  }

  @Post(':id/notify/retry')
  @UseGuards(ApiTokenGuard)
  async retryNotify(@Param('id') id: string) {
    return this.jobsService.triggerNotifyRetry(id);
  }

  @Post(':id/cancel')
  @UseGuards(ApiTokenGuard)
  async cancelJob(@Param('id') id: string) {
    return this.jobsService.cancelJob(id);
  }
}
