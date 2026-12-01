function isAcPayeeOnly(customFields) {
  if (!Array.isArray(customFields)) return false;

  const field = customFields.find((customField) => {
    const label = String(customField.label || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const apiName = String(customField.api_name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return label === 'acpayee' || label === 'acpayeonly' ||
      apiName === 'cfacpayee' || apiName === 'cfacpayeonly';
  });
  if (!field) return false;

  const value = field.value_formatted || field.value;
  if (value === true) return true;
  const normalizedValue = String(value || '').trim().toLowerCase();
  return ['true', 'yes', 'y', '1', 'a/c payee', 'a/c payee only'].includes(normalizedValue);
}

module.exports = { isAcPayeeOnly };
