import { Global, Module } from '@nestjs/common'
import { AuditService } from './audit/audit.service'
import { phoneIdentityProvider, PhoneIdentityVerifier } from './firebase/phone-identity'
import { MailService, mailSenderProvider } from './mail/mail.service'
import { LiveService } from './realtime/live.service'
import { RateLimitService } from './security/rate-limit.service'

// Cross-cutting services every feature module may use.
@Global()
@Module({
  providers: [AuditService, LiveService, RateLimitService, mailSenderProvider, MailService, phoneIdentityProvider],
  exports: [AuditService, LiveService, RateLimitService, MailService, PhoneIdentityVerifier],
})
export class CommonModule {}
