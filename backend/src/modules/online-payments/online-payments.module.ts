import { Module } from '@nestjs/common'
import { AppointmentsModule } from '../appointments/appointments.module'
import { BillingModule } from '../billing/billing.module'
import { PatientAuthModule } from '../patient-auth/patient-auth.module'
import { CheckoutService } from './checkout.service'
import { GatewayService } from './gateway.service'
import { OnlinePaymentsController, PatientPaymentsController, PaymentGatewayController, RazorpayWebhookController } from './online-payments.controller'
import { OnlinePaymentsService } from './online-payments.service'
import { OnlineRefundsService } from './online-refunds.service'
import { HttpRazorpayClient, RAZORPAY } from './razorpay.client'
import { RazorpayWebhooksService } from './razorpay-webhooks.service'
import { ReconcileWorker } from './reconcile.worker'
import { SettlementService } from './settlement.service'

@Module({
  imports: [AppointmentsModule, BillingModule, PatientAuthModule],
  controllers: [PaymentGatewayController, OnlinePaymentsController, PatientPaymentsController, RazorpayWebhookController],
  providers: [GatewayService, SettlementService, CheckoutService, OnlineRefundsService, OnlinePaymentsService, RazorpayWebhooksService, ReconcileWorker, { provide: RAZORPAY, useClass: HttpRazorpayClient }],
  exports: [CheckoutService],
})
export class OnlinePaymentsModule {}
