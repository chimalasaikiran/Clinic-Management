import { Module } from '@nestjs/common'
import { PatientsModule } from '../patients/patients.module'
import { SchedulingModule } from '../scheduling/scheduling.module'
import { ClaimsService } from './claims.service'
import { ClaimsController, PoliciesController } from './insurance.controller'
import { PoliciesService } from './policies.service'

// Patient policies and claims. The clinic's partners and agreements are in modules/configuration.
@Module({
  imports: [PatientsModule, SchedulingModule],
  controllers: [PoliciesController, ClaimsController],
  providers: [PoliciesService, ClaimsService],
  // NHCX sends claims after the same checks as a manual submission.
  exports: [ClaimsService],
})
export class InsuranceModule {}
