import { Module } from '@nestjs/common'
import { AbdmModule } from '../abdm/abdm.module'
import { InsuranceModule } from '../insurance/insurance.module'
import { SchedulingModule } from '../scheduling/scheduling.module'
import { NhcxClaimsService } from './claims-exchange.service'
import { NhcxMessagesService } from './messages.service'
import { NhcxClient } from './nhcx.client'
import { NhcxController, NhcxEndpointController } from './nhcx.controller'
import { NhcxWorker } from './nhcx.worker'
import { NhcxParticipantsService } from './participants.service'
import { NhcxQueriesService } from './queries.service'

// NHCX, the claims exchange. It uses the ABDM connection (client, session token, at-rest key) from AbdmModule.
// Claims (eligibility, pre-auth, claim, queries, payment notices) register what each incoming message does with
// NhcxMessagesService.register and queue their messages with NhcxMessagesService.enqueue.
@Module({
  imports: [AbdmModule, InsuranceModule, SchedulingModule],
  controllers: [NhcxController, NhcxEndpointController],
  providers: [NhcxClient, NhcxParticipantsService, NhcxMessagesService, NhcxClaimsService, NhcxQueriesService, NhcxWorker],
  exports: [NhcxMessagesService, NhcxParticipantsService],
})
export class NhcxModule {}
