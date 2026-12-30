'use strict';

const ROLES = Object.freeze({
  admin: 'المدير',
  supervisor: 'المشرف',
  support: 'خدمة العملاء',
  sales: 'المبيعات',
  followup: 'المتابعة'
});

const CONVERSATION_STATUS = Object.freeze({
  open: 'مفتوحة',
  pending: 'بانتظار الموظف',
  assigned: 'مسندة',
  closed: 'مغلقة'
});

const MESSAGE_ROLES = Object.freeze({
  user: 'العميل',
  assistant: 'المساعد الآلي',
  employee: 'الموظف',
  system: 'النظام'
});

const CHANNEL_TYPES = Object.freeze({
  manual: 'يدوي / اختبار',
  whatsapp_cloud: 'WhatsApp Business API (Meta Cloud) — رسمي بقوالب',
  whatsapp_web: 'WhatsApp Web (يتطلب موافقة)',
  whatsapp_device: 'WhatsApp التطبيق (إرسال مباشر من الهاتف)',
  sms: 'SMS',
  android_future: 'تطبيق Android مستقبلي'
});

const CHANNEL_STATUS = Object.freeze({
  active: 'نشط',
  inactive: 'متوقف',
  pending_approval: 'بانتظار الموافقة',
  error: 'خطأ'
});

const AI_PROVIDER_TYPES = Object.freeze({
  ollama: 'Ollama محلي',
  openai_compatible: 'متوافق مع OpenAI (محلي أو مجاني)'
});

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];

const API_VERSION = 'v1';
const APP_NAME = 'Alalamia AI Commerce System';
const APP_VERSION = '1.2.0';

module.exports = {
  ROLES,
  CONVERSATION_STATUS,
  MESSAGE_ROLES,
  CHANNEL_TYPES,
  CHANNEL_STATUS,
  AI_PROVIDER_TYPES,
  LOG_LEVELS,
  API_VERSION,
  APP_NAME,
  APP_VERSION
};
