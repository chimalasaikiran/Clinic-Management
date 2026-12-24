import { Module } from '@nestjs/common'
import { MessagingModule } from '../messaging/messaging.module'
import { SchedulingModule } from '../scheduling/scheduling.module'
import { AbdmBridgeController, AbdmController } from './abdm.controller'
import { AbdmWorker } from './abdm.worker'
import { AbdmCallbackHandlers } from './callback-handlers'
import { AbdmCallbacksService } from './callbacks.service'
import { AbdmCareContextsService } from './care-contexts.service'
import { AbdmFacilitiesService } from './facilities.service'
import { ABDM_FETCH, AbdmGateway } from './gateway.client'
import { AbdmHipLinkingService } from './hip-linking.service'
import { AbdmHipTransferService } from './hip-transfer.service'
import { AbdmHiuService } from './hiu.service'
import { AbdmTransactionsService } from './transactions.service'
import { AbdmUserLinkingService } from './user-linking.service'

// ABDM foundation: the gateway client, the bridge that receives ABDM's callbacks, the exchange log and its worker.
// ABHA (M1), record sharing (M2) and record requests (M3) build on it: they queue calls through
// AbdmTransactionsService.enqueue and register what each callback does with AbdmCallbackHandlers.
// Record requests (M3) apply the chart's care scope, hence SchedulingModule.
// Linking (M2) sends the patient-started linking code through the clinic's own SMS channel, hence MessagingModule.
@Module({
  imports: [MessagingModule, SchedulingModule],
  controllers: [AbdmController, AbdmBridgeController],
  providers: [
    // Integration tests replace this with a fake ABDM gateway.
    { provide: ABDM_FETCH, useValue: globalThis.fetch.bind(globalThis) },
    AbdmGateway,
    AbdmTransactionsService,
    AbdmCallbacksService,
    AbdmCallbackHandlers,
    AbdmFacilitiesService,
    AbdmCareContextsService,
    AbdmHipLinkingService,
    AbdmUserLinkingService,
    AbdmHipTransferService,
    AbdmHiuService,
    AbdmWorker,
  ],
  exports: [ABDM_FETCH, AbdmGateway, AbdmTransactionsService, AbdmCallbackHandlers, AbdmCareContextsService, AbdmHipLinkingService],
})
export class AbdmModule {}
