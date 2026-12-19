'use strict';

/**
 * Central permission matrix. Every API route declares one permission.
 * Roles are additive; admin implicitly has every permission.
 */
const PERMISSIONS = Object.freeze({
  DASHBOARD_VIEW: 'dashboard.view',
  CONVERSATIONS_VIEW: 'conversations.view',
  CONVERSATIONS_REPLY: 'conversations.reply',
  CONVERSATIONS_ASSIGN: 'conversations.assign',
  CONVERSATIONS_CLOSE: 'conversations.close',
  CUSTOMERS_VIEW: 'customers.view',
  CUSTOMERS_EDIT: 'customers.edit',
  EMPLOYEES_VIEW: 'employees.view',
  EMPLOYEES_MANAGE: 'employees.manage',
  ROLES_MANAGE: 'roles.manage',
  CHANNELS_VIEW: 'channels.view',
  CHANNELS_MANAGE: 'channels.manage',
  AI_VIEW: 'ai.view',
  AI_MANAGE: 'ai.manage',
  KNOWLEDGE_VIEW: 'knowledge.view',
  KNOWLEDGE_SYNC: 'knowledge.sync',
  KNOWLEDGE_MANAGE: 'knowledge.manage',
  STORE_VIEW: 'store.view',
  STORE_MANAGE: 'store.manage',
  STORE_CART: 'store.cart',
  SETTINGS_VIEW: 'settings.view',
  SETTINGS_MANAGE: 'settings.manage',
  LOGS_VIEW: 'logs.view',
  REPORTS_VIEW: 'reports.view',
  BACKUP_VIEW: 'backup.view',
  BACKUP_MANAGE: 'backup.manage',
  ANDROID_DEVICES_VIEW: 'android_devices.view',
  ANDROID_DEVICES_MANAGE: 'android_devices.manage',
  ANDROID_DATA_VIEW: 'android_data.view',
  ANDROID_DATA_MANAGE: 'android_data.manage'
});

const ROLE_PERMISSIONS = Object.freeze({
  admin: ['*'],
  supervisor: [
    PERMISSIONS.DASHBOARD_VIEW,
    PERMISSIONS.CONVERSATIONS_VIEW,
    PERMISSIONS.CONVERSATIONS_REPLY,
    PERMISSIONS.CONVERSATIONS_ASSIGN,
    PERMISSIONS.CONVERSATIONS_CLOSE,
    PERMISSIONS.CUSTOMERS_VIEW,
    PERMISSIONS.CUSTOMERS_EDIT,
    PERMISSIONS.EMPLOYEES_VIEW,
    PERMISSIONS.CHANNELS_VIEW,
    PERMISSIONS.AI_VIEW,
    PERMISSIONS.KNOWLEDGE_VIEW,
    PERMISSIONS.KNOWLEDGE_SYNC,
    PERMISSIONS.KNOWLEDGE_MANAGE,
    PERMISSIONS.STORE_VIEW,
    PERMISSIONS.STORE_CART,
    PERMISSIONS.LOGS_VIEW,
    PERMISSIONS.REPORTS_VIEW,
    PERMISSIONS.BACKUP_VIEW,
    PERMISSIONS.ANDROID_DEVICES_VIEW,
    PERMISSIONS.ANDROID_DATA_VIEW
  ],
  support: [
    PERMISSIONS.DASHBOARD_VIEW,
    PERMISSIONS.CONVERSATIONS_VIEW,
    PERMISSIONS.CONVERSATIONS_REPLY,
    PERMISSIONS.CONVERSATIONS_CLOSE,
    PERMISSIONS.CUSTOMERS_VIEW,
    PERMISSIONS.CUSTOMERS_EDIT,
    PERMISSIONS.STORE_VIEW,
    PERMISSIONS.STORE_CART,
    PERMISSIONS.KNOWLEDGE_VIEW
  ],
  sales: [
    PERMISSIONS.DASHBOARD_VIEW,
    PERMISSIONS.CONVERSATIONS_VIEW,
    PERMISSIONS.CONVERSATIONS_REPLY,
    PERMISSIONS.CONVERSATIONS_CLOSE,
    PERMISSIONS.CUSTOMERS_VIEW,
    PERMISSIONS.CUSTOMERS_EDIT,
    PERMISSIONS.STORE_VIEW,
    PERMISSIONS.STORE_CART,
    PERMISSIONS.KNOWLEDGE_VIEW,
    PERMISSIONS.REPORTS_VIEW
  ],
  followup: [
    PERMISSIONS.DASHBOARD_VIEW,
    PERMISSIONS.CONVERSATIONS_VIEW,
    PERMISSIONS.CUSTOMERS_VIEW,
    PERMISSIONS.REPORTS_VIEW
  ]
});

function permissionsForRole(role) {
  return ROLE_PERMISSIONS[role] || [];
}

function roleHasPermission(role, permission) {
  const list = permissionsForRole(role);
  return list.includes('*') || list.includes(permission);
}

module.exports = { PERMISSIONS, ROLE_PERMISSIONS, permissionsForRole, roleHasPermission };
