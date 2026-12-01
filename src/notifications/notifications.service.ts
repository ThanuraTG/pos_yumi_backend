import { Injectable, BadRequestException, NotFoundException, Logger, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { SendWhatsappReminderDto } from './dto/send-reminder.dto';
import { NotificationChannel, NotificationStatus } from '@prisma/client';
import * as crypto from 'crypto';
import { parseBigInt } from '../common/utils/parse-id.util';

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async getLogs(customerId?: string) {
    return await this.prisma.notificationLog.findMany({
      where: customerId ? { customerId: parseBigInt(customerId, 'Customer ID') } : {},
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: {
        customer: {
          select: { id: true, name: true, phone: true }
        }
      }
    });
  }

  private async sendToMetaWhatsAppApi(
    toPhone: string,
    textOrTemplate: any
  ): Promise<{ messageId: string | null; status: NotificationStatus; errorMessage?: string }> {
    const token = process.env.WHATSAPP_ACCESS_TOKEN || process.env.WHATSAPP_API_TOKEN;
    const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
    const apiUrl = (process.env.WHATSAPP_API_URL || 'https://graph.facebook.com/v19.0').replace(/\/+$/, '');
    const cleanPhone = toPhone.replace(/\D/g, '');

    const isPlaceholderToken =
      !token ||
      token === 'YOUR_PERMANENT_META_SYSTEM_USER_TOKEN' ||
      token.includes('demo') ||
      token.includes('test');
    const isPlaceholderPhoneId = !phoneId || phoneId === 'YOUR_PHONE_NUMBER_ID';

    if (isPlaceholderToken || isPlaceholderPhoneId) {
      const reason = 'Meta WhatsApp Business API credentials (WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID) are not configured.';
      this.logger.warn(reason);
      return {
        messageId: null,
        status: NotificationStatus.FAILED,
        errorMessage: reason
      };
    }

    try {
      const url = `${apiUrl}/${phoneId}/messages`;
      const body =
        typeof textOrTemplate === 'string'
          ? {
              messaging_product: 'whatsapp',
              recipient_type: 'individual',
              to: cleanPhone,
              type: 'text',
              text: { preview_url: false, body: textOrTemplate }
            }
          : {
              messaging_product: 'whatsapp',
              recipient_type: 'individual',
              to: cleanPhone,
              ...textOrTemplate
            };

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(body),
          signal: controller.signal
        });
      } finally {
        clearTimeout(timeoutId);
      }

      if (res.ok) {
        const data = (await res.json()) as any;
        const wamid = data?.messages?.[0]?.id;
        if (wamid) {
          return { messageId: wamid, status: NotificationStatus.SENT };
        }
        return {
          messageId: null,
          status: NotificationStatus.FAILED,
          errorMessage: 'Meta Graph API response did not include a message ID'
        };
      }

      const errData = await res.text();
      const errMsg = `Meta Graph API error ${res.status}: ${errData}`;
      this.logger.warn(errMsg);
      return {
        messageId: null,
        status: NotificationStatus.FAILED,
        errorMessage: errMsg
      };
    } catch (err: any) {
      const errMsg = `Failed to dispatch message to Meta Graph API: ${err.message}`;
      this.logger.warn(errMsg);
      return {
        messageId: null,
        status: NotificationStatus.FAILED,
        errorMessage: errMsg
      };
    }
  }

  async sendReminder(dto: SendWhatsappReminderDto) {
    const customer = await this.prisma.customer.findUnique({
      where: { id: parseBigInt(dto.customerId, 'Customer ID') }
    });
    if (!customer) throw new NotFoundException(`Customer ${dto.customerId} not found`);

    // Section 3.12: Strict consent enforcement
    if (!customer.whatsappConsent) {
      throw new BadRequestException(
        `Customer ${customer.name} has NOT provided explicit consent for WhatsApp reminders. Operation blocked.`
      );
    }

    const templateName = 'pharmacy_dosage_reminder';
    const payload = {
      patientName: customer.name,
      medicineName: dto.medicineName,
      dosage: dto.dosageInstruction,
      scheduledTime: dto.scheduledTime || 'DAILY',
      pharmacyContact: '+94 11 234 5678'
    };

    const dispatch = await this.sendToMetaWhatsAppApi(
      customer.phone,
      `Hello ${customer.name}, this is a reminder from your pharmacy to take ${dto.medicineName}: ${dto.dosageInstruction}. Scheduled time: ${dto.scheduledTime || 'DAILY'}.`
    );

    // Record notification log entry
    const log = await this.prisma.notificationLog.create({
      data: {
        customerId: customer.id,
        channel: NotificationChannel.WHATSAPP,
        recipientPhone: customer.phone,
        templateName,
        payload,
        providerMessageId: dispatch.messageId,
        status: dispatch.status,
        errorMessage: dispatch.errorMessage || null,
        sentAt: dispatch.status === NotificationStatus.SENT ? new Date() : null
      }
    });

    this.logger.log(`WhatsApp reminder dispatch status=${dispatch.status} for ${customer.phone} (${customer.name})`);

    return {
      success: dispatch.status === NotificationStatus.SENT,
      logId: log.id.toString(),
      recipient: customer.phone,
      providerMessageId: dispatch.messageId,
      status: dispatch.status,
      errorMessage: dispatch.errorMessage
    };
  }

  async dispatchDailyReminders(timeSlot: 'MORNING' | 'AFTERNOON' | 'NIGHT') {
    // Scan all active customers who granted WhatsApp consent
    const eligibleCustomers = await this.prisma.customer.findMany({
      where: {
        whatsappConsent: true
      }
    });

    const results: any[] = [];
    for (const c of eligibleCustomers) {
      const reminderText = `Good ${timeSlot.toLowerCase()} from ${process.env.PHARMACY_NAME || 'PharmaSys'}. Please remember to take your scheduled medications.`;
      const dispatch = await this.sendToMetaWhatsAppApi(c.phone, reminderText);

      const log = await this.prisma.notificationLog.create({
        data: {
          customerId: c.id,
          channel: NotificationChannel.WHATSAPP,
          recipientPhone: c.phone,
          templateName: `daily_reminder_${timeSlot.toLowerCase()}`,
          payload: {
            timeSlot,
            patientName: c.name,
            reminderMessage: reminderText
          },
          providerMessageId: dispatch.messageId,
          status: dispatch.status,
          errorMessage: dispatch.errorMessage || null,
          sentAt: dispatch.status === NotificationStatus.SENT ? new Date() : null
        }
      });
      results.push(log);
    }

    return {
      timeSlot,
      dispatchedCount: results.filter((r) => r.status === NotificationStatus.SENT).length,
      failedCount: results.filter((r) => r.status === NotificationStatus.FAILED).length,
      timestamp: new Date().toISOString()
    };
  }

  async sendTestNotification(phone = '+94771234567') {
    const messageText = `${process.env.PHARMACY_NAME || 'PharmaSys'} WhatsApp Business API connectivity test.`;
    const dispatch = await this.sendToMetaWhatsAppApi(phone, messageText);

    const log = await this.prisma.notificationLog.create({
      data: {
        channel: NotificationChannel.WHATSAPP,
        recipientPhone: phone,
        templateName: 'pharmacy_system_connectivity_test',
        payload: {
          message: messageText,
          testedAt: new Date().toISOString()
        },
        providerMessageId: dispatch.messageId,
        status: dispatch.status,
        errorMessage: dispatch.errorMessage || null,
        sentAt: dispatch.status === NotificationStatus.SENT ? new Date() : null
      }
    });

    return {
      success: dispatch.status === NotificationStatus.SENT,
      providerMessageId: dispatch.messageId,
      status: dispatch.status,
      errorMessage: dispatch.errorMessage,
      logId: log.id.toString(),
      recipient: phone
    };
  }

  async getConfig() {
    const token = process.env.WHATSAPP_ACCESS_TOKEN || process.env.WHATSAPP_API_TOKEN || '';
    const appSecret = process.env.WHATSAPP_APP_SECRET || process.env.META_APP_SECRET || '';
    const verifyToken = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '';
    const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID || '';

    return {
      apiUrl: process.env.WHATSAPP_API_URL || 'https://graph.facebook.com/v19.0',
      phoneNumberId: phoneId === 'YOUR_PHONE_NUMBER_ID' ? '' : phoneId,
      wabaId: process.env.WHATSAPP_WABA_ID === 'YOUR_WHATSAPP_BUSINESS_ACCOUNT_ID' ? '' : (process.env.WHATSAPP_WABA_ID || ''),
      hasToken: Boolean(token && token !== 'YOUR_PERMANENT_META_SYSTEM_USER_TOKEN'),
      webhookUrl: process.env.WHATSAPP_WEBHOOK_URL || '',
      hasWebhookVerifyToken: Boolean(verifyToken),
      webhookVerified: Boolean(
        verifyToken &&
          appSecret &&
          appSecret !== 'YOUR_META_APP_SECRET'
      ),
      queueStatus: 'ACTIVE',
      rateLimitPerSec: Number(process.env.WHATSAPP_RATE_LIMIT_PER_SEC) || 10,
      autoRules: {
        medicineTimeReminders: true,
        dailyMedicineReminders: true,
        prescriptionRefillReminders: true,
        medicineReorderReminders: true,
        appointmentReminders: true,
        paymentReminders: true,
        invoiceSharing: true,
        purchaseConfirmation: true,
        orderReadyNotifications: true,
        birthdayGreetings: true,
        importantCustomerNotifications: true,
        lowStockManagerAlerts: true,
        dailyCashClosingAlerts: true
      }
    };
  }

  async getTemplates() {
    let name = process.env.PHARMACY_NAME || 'PharmaSys';
    let phone = process.env.PHARMACY_PHONE || '+94 11 234 5678';
    let currency = process.env.DEFAULT_CURRENCY || 'LKR';

    try {
      const dbSettings = await this.prisma.pharmacySetting.findMany({
        where: { settingKey: { in: ['PHARMACY_NAME', 'PHARMACY_PHONE', 'DEFAULT_CURRENCY'] } }
      });
      dbSettings.forEach((s) => {
        if (s.settingKey === 'PHARMACY_NAME' && s.settingValue) name = s.settingValue;
        if (s.settingKey === 'PHARMACY_PHONE' && s.settingValue) phone = s.settingValue;
        if (s.settingKey === 'DEFAULT_CURRENCY' && s.settingValue) currency = s.settingValue;
      });
    } catch (e) {
      // Fallback to process.env defaults
    }

    return [
      {
        id: 'tpl_01',
        name: 'pharmacy_dosage_reminder',
        category: 'UTILITY',
        language: 'en_US',
        status: 'APPROVED',
        header: 'Medication Schedule Notice',
        body: `Hello {{1}}, this is a friendly reminder from ${name} to take your {{2}} ({{3}}) scheduled for {{4}}.`,
        footer: `Reply STOP to opt out | ${name} Health`,
        buttons: ['Taken', 'Remind in 1 Hour']
      },
      {
        id: 'tpl_02',
        name: 'prescription_refill_prompt',
        category: 'UTILITY',
        language: 'en_US',
        status: 'APPROVED',
        header: 'Prescription Refill Due',
        body: `Dear {{1}}, your prescription for {{2}} is due for refill on {{3}}. Reply YES to reserve your batch.`,
        footer: `${name} Pharmacy | Tel: ${phone}`,
        buttons: ['Confirm Refill', 'Call Pharmacy']
      },
      {
        id: 'tpl_03',
        name: 'invoice_receipt_share',
        category: 'UTILITY',
        language: 'en_US',
        status: 'APPROVED',
        header: 'E-Receipt & Invoice',
        body: `Thank you for your purchase at ${name}, {{1}}! Your invoice #{{2}} for ${currency} {{3}} has been generated. You can download your official receipt below.`,
        footer: `Tax Invoice | ${name} Pharmacy`,
        buttons: ['Download PDF Receipt']
      },
      {
        id: 'tpl_04',
        name: 'order_ready_pickup',
        category: 'UTILITY',
        language: 'en_US',
        status: 'APPROVED',
        header: 'Order Ready for Pickup',
        body: `Hello {{1}}, your medicine order #{{2}} is verified and packed. Please collect it at Counter 1.`,
        footer: `${name} Pharmacy`,
        buttons: ['Directions to Store']
      },
      {
        id: 'tpl_05',
        name: 'payment_reminder',
        category: 'UTILITY',
        language: 'en_US',
        status: 'APPROVED',
        header: 'Account Payment Due',
        body: `Dear {{1}}, you have an outstanding credit balance of ${currency} {{2}} due by {{3}}. Kindly settle via counter or bank transfer.`,
        footer: `Finance Desk | ${name} Pharmacy`,
        buttons: ['Pay via QR', 'View Statement']
      },
      {
        id: 'tpl_06',
        name: 'appointment_reminder',
        category: 'UTILITY',
        language: 'en_US',
        status: 'APPROVED',
        header: 'Clinic Appointment Reminder',
        body: `Hello {{1}}, reminder for your consultation with Dr. {{2}} on {{3}} at {{4}}.`,
        footer: 'Medical Consultation Desk',
        buttons: ['Confirm', 'Reschedule']
      },
      {
        id: 'tpl_07',
        name: 'birthday_greeting',
        category: 'MARKETING',
        language: 'en_US',
        status: 'APPROVED',
        header: 'Happy Birthday!',
        body: `Wishing you a very Happy Birthday {{1}}! Enjoy a special 10% wellness discount at ${name} this week using code BDAY10.`,
        footer: `${name} Wellness Club`,
        buttons: ['Claim Voucher']
      },
      {
        id: 'tpl_08',
        name: 'important_customer_notice',
        category: 'UTILITY',
        language: 'en_US',
        status: 'APPROVED',
        header: 'Important Healthcare Notice',
        body: 'Dear {{1}}, {{2}}',
        footer: `Official Notice | ${name} Pharmacy`,
        buttons: ['Acknowledge']
      }
    ];
  }

  async retryNotification(logId: string) {
    const parsedId = parseBigInt(logId, 'Log ID');
    const log = await this.prisma.notificationLog.findUnique({
      where: { id: parsedId }
    });
    if (!log) throw new NotFoundException(`Notification log ${logId} not found`);

    const payloadObj = (log.payload as Record<string, any>) || {};
    const messageBody =
      payloadObj.customText ||
      payloadObj.reminderMessage ||
      payloadObj.message ||
      `Notification from ${process.env.PHARMACY_NAME || 'PharmaSys'}`;
    const dispatch = await this.sendToMetaWhatsAppApi(log.recipientPhone, messageBody);

    const updated = await this.prisma.notificationLog.update({
      where: { id: parsedId },
      data: {
        status: dispatch.status,
        errorMessage: dispatch.errorMessage || null,
        providerMessageId: dispatch.messageId,
        sentAt: dispatch.status === NotificationStatus.SENT ? new Date() : log.sentAt
      }
    });

    return {
      success: dispatch.status === NotificationStatus.SENT,
      message:
        dispatch.status === NotificationStatus.SENT
          ? `Message ${logId} resent successfully`
          : dispatch.errorMessage || `Message ${logId} retry failed`,
      log: {
        ...updated,
        id: updated.id.toString(),
        customerId: updated.customerId ? updated.customerId.toString() : null
      }
    };
  }

  async sendCustomMessage(dto: {
    phone: string;
    templateName?: string;
    customerId?: string;
    customText?: string;
    params?: any;
    isTransactional?: boolean;
  }) {
    let customerIdBigInt: bigint | null = null;
    if (dto.customerId) {
      customerIdBigInt = parseBigInt(dto.customerId, 'Customer ID');
      const customer = await this.prisma.customer.findUnique({ where: { id: customerIdBigInt } });
      if (customer && !customer.whatsappConsent && !dto.isTransactional) {
        throw new BadRequestException(`Customer ${customer.name} has not provided consent for WhatsApp messages.`);
      }
    }

    const dispatch = await this.sendToMetaWhatsAppApi(
      dto.phone,
      dto.customText || `Notification from ${process.env.PHARMACY_NAME || 'PharmaSys'}`
    );

    const log = await this.prisma.notificationLog.create({
      data: {
        customerId: customerIdBigInt,
        channel: NotificationChannel.WHATSAPP,
        recipientPhone: dto.phone,
        templateName: dto.templateName || 'custom_notification',
        payload: {
          customText: dto.customText,
          params: dto.params,
          sentAt: new Date().toISOString()
        },
        providerMessageId: dispatch.messageId,
        status: dispatch.status,
        errorMessage: dispatch.errorMessage || null,
        sentAt: dispatch.status === NotificationStatus.SENT ? new Date() : null
      }
    });

    return {
      success: dispatch.status === NotificationStatus.SENT,
      logId: log.id.toString(),
      recipient: dto.phone,
      providerMessageId: dispatch.messageId,
      status: dispatch.status,
      errorMessage: dispatch.errorMessage
    };
  }

  /**
   * Verify incoming Meta WhatsApp Webhook GET subscription
   */
  verifyWebhook(mode?: string, token?: string, challenge?: string): string {
    const expectedToken = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;

    this.logger.log(`WhatsApp Webhook GET Verification: mode="${mode}"`);

    if (mode === 'subscribe' && token && expectedToken && token === expectedToken) {
      this.logger.log(`WhatsApp Webhook verified successfully! Returning challenge: ${challenge}`);
      return challenge || '';
    }

    this.logger.warn(`WhatsApp Webhook verification rejected: Token mismatch or invalid mode.`);
    throw new ForbiddenException('Invalid verification token or mode');
  }

  /**
   * Verify incoming Meta WhatsApp Webhook POST signature (X-Hub-Signature-256)
   */
  verifyWebhookSignature(rawBody: any, signatureHeader?: string): boolean {
    const appSecret = process.env.WHATSAPP_APP_SECRET || process.env.META_APP_SECRET;
    if (!appSecret || appSecret === 'YOUR_META_APP_SECRET') {
      this.logger.warn('Rejected WhatsApp Webhook: WHATSAPP_APP_SECRET is not configured');
      return false;
    }

    if (!signatureHeader) {
      return false;
    }

    const parts = signatureHeader.split('=');
    const signature = parts[1];
    if (!signature) {
      return false;
    }

    const payload = Buffer.isBuffer(rawBody)
      ? rawBody
      : typeof rawBody === 'string'
      ? Buffer.from(rawBody)
      : Buffer.from(JSON.stringify(rawBody));

    const expectedHash = crypto
      .createHmac('sha256', appSecret)
      .update(payload)
      .digest('hex');

    try {
      const sigBuf = Buffer.from(signature, 'hex');
      const expBuf = Buffer.from(expectedHash, 'hex');
      if (sigBuf.length !== expBuf.length) {
        return false;
      }
      return crypto.timingSafeEqual(sigBuf, expBuf);
    } catch {
      return false;
    }
  }

  /**
   * Process incoming Meta WhatsApp Webhook POST events
   * Handles delivery receipts, read statuses, and incoming customer replies
   */
  async processWhatsAppWebhook(payload: any) {
    if (!payload || !payload.entry) {
      this.logger.warn('Received empty or malformed WhatsApp webhook payload');
      return { received: true };
    }

    for (const entry of payload.entry) {
      if (!entry.changes) continue;

      for (const change of entry.changes) {
        const val = change.value;
        if (!val) continue;

        // 1. Process Delivery Status Updates (sent, delivered, read, failed)
        if (val.statuses && Array.isArray(val.statuses)) {
          for (const s of val.statuses) {
            await this.handleStatusUpdate(s);
          }
        }

        // 2. Process Incoming Customer Messages / Replies
        if (val.messages && Array.isArray(val.messages)) {
          for (const m of val.messages) {
            await this.handleIncomingMessage(m, val.contacts);
          }
        }
      }
    }

    return { success: true };
  }

  private async handleStatusUpdate(statusObj: any) {
    const wamid = statusObj.id; // e.g. "wamid.HBgM..."
    const statusStr = (statusObj.status || '').toLowerCase();

    this.logger.log(`WhatsApp Status Update for ${wamid}: ${statusStr}`);

    let mappedStatus: NotificationStatus | null = null;
    if (statusStr === 'delivered') mappedStatus = NotificationStatus.DELIVERED;
    else if (statusStr === 'read') mappedStatus = NotificationStatus.READ;
    else if (statusStr === 'sent') mappedStatus = NotificationStatus.SENT;
    else if (statusStr === 'failed') mappedStatus = NotificationStatus.FAILED;

    if (!mappedStatus) return;

    try {
      const existing = await this.prisma.notificationLog.findFirst({
        where: { providerMessageId: wamid }
      });

      if (existing) {
        const errorMsg = statusObj.errors?.[0]?.message || statusObj.errors?.[0]?.title;
        await this.prisma.notificationLog.update({
          where: { id: existing.id },
          data: {
            status: mappedStatus,
            errorMessage: errorMsg || existing.errorMessage
          }
        });
      }
    } catch (err: any) {
      this.logger.error(`Failed to update notification status for ${wamid}: ${err.message}`);
    }
  }

  private async handleIncomingMessage(msg: any, contacts?: any[]) {
    const fromPhone = msg.from; // e.g. "94771234567"
    const textBody =
      msg.text?.body ||
      msg.interactive?.button_reply?.title ||
      msg.button?.text ||
      '';
    const wamid = msg.id;

    this.logger.log(`Incoming WhatsApp message from ${fromPhone}: "${textBody}"`);

    // Normalize phone numbers for search
    const cleanPhone = fromPhone.replace(/\D/g, '');
    const localPhone = cleanPhone.startsWith('94') ? '0' + cleanPhone.slice(2) : cleanPhone;
    const intlPhone = cleanPhone.startsWith('94') ? '+' + cleanPhone : '+94' + cleanPhone.replace(/^0/, '');

    // Find customer in database
    const customer = await this.prisma.customer.findFirst({
      where: {
        OR: [
          { phone: fromPhone },
          { phone: cleanPhone },
          { phone: localPhone },
          { phone: intlPhone },
          { whatsappNumber: fromPhone },
          { whatsappNumber: cleanPhone },
          { whatsappNumber: localPhone },
          { whatsappNumber: intlPhone }
        ]
      }
    });

    const upperText = textBody.trim().toUpperCase();

    // Check opt-out keywords (PDPA Compliance)
    if (customer && (upperText === 'STOP' || upperText === 'UNSUBSCRIBE' || upperText === 'OPTOUT')) {
      await this.prisma.customer.update({
        where: { id: customer.id },
        data: {
          whatsappConsent: false,
          medicineReminderConsent: false,
          consentAt: new Date()
        }
      });
      this.logger.log(`Customer ${customer.name} (${customer.phone}) opted out of WhatsApp messages.`);
    }

    // Check opt-in keywords
    if (customer && (upperText === 'START' || upperText === 'YES' || upperText === 'OPTIN')) {
      await this.prisma.customer.update({
        where: { id: customer.id },
        data: {
          whatsappConsent: true,
          consentAt: new Date()
        }
      });
      this.logger.log(`Customer ${customer.name} (${customer.phone}) opted in to WhatsApp messages.`);
    }

    // Record incoming message in NotificationLog
    try {
      await this.prisma.notificationLog.create({
        data: {
          customerId: customer?.id || null,
          channel: NotificationChannel.WHATSAPP,
          recipientPhone: fromPhone,
          templateName: 'incoming_customer_reply',
          payload: {
            from: fromPhone,
            messageText: textBody,
            type: msg.type,
            contactName: contacts?.[0]?.profile?.name || customer?.name || 'WhatsApp Customer',
            receivedAt: new Date().toISOString()
          },
          providerMessageId: wamid,
          status: NotificationStatus.READ,
          sentAt: new Date()
        }
      });
    } catch (err: any) {
      this.logger.error(`Failed to record incoming message log: ${err.message}`);
    }
  }
}

