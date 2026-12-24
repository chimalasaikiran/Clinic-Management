import { Injectable, Module, OnApplicationShutdown, OnModuleInit } from '@nestjs/common'
import { AbdmModule } from '../abdm/abdm.module'
import { AbdmGateway } from '../abdm/gateway.client'
import { PatientsModule } from '../patients/patients.module'
import { AbhaFlowsService } from './abha-flows.service'
import { AbhaLinksService } from './abha-links.service'
import { AbhaClient } from './abha.client'
import { AbhaController, ScanShareController } from './abha.controller'
import { PatientAbhaController } from './patient-abha.controller'
import { PatientAbhaService } from './patient-abha.service'
import { ScanShareService } from './scan-share.service'

// Clears the working state of ABHA journeys that ended or expired, hourly, on the instance that runs the ABDM worker.
@Injectable()
class AbhaHousekeeping implements OnModuleInit, OnApplicationShutdown {
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly flows: AbhaFlowsService,
    private readonly gateway: AbdmGateway,
  ) {}

  onModuleInit() {
    const { workerEnabled, configured, key } = this.gateway.settings
    if (!workerEnabled || !configured || !key) return
    this.timer = setInterval(() => void this.flows.purge().catch(() => undefined), 60 * 60_000)
    this.timer.unref()
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer)
  }
}

// ABHA (ABDM M1): creating and verifying ABHAs at the desk, linking them to records, Scan & Share at the counter, and
// a patient verifying their own ABHA in the patient app.
@Module({
  imports: [AbdmModule, PatientsModule],
  controllers: [AbhaController, ScanShareController, PatientAbhaController],
  providers: [AbhaClient, AbhaFlowsService, AbhaLinksService, ScanShareService, PatientAbhaService, AbhaHousekeeping],
})
export class AbhaModule {}
