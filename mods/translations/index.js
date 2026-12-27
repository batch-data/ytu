import i18n from 'i18next';
import resources from './i18nResources.js';

const BRAND_NAME = 'YouTube Unchanged';

// Rebrand translations at runtime so every language shows the new name.
function rebrandResource(value) {
  if (typeof value === 'string') return value.replace(/TizenTube/g, BRAND_NAME);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = rebrandResource(value[i]);
    return value;
  }
  if (value && typeof value === 'object') {
    for (const key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        value[key] = rebrandResource(value[key]);
      }
    }
    return value;
  }
  return value;
}

for (const language in resources) {
  if (Object.prototype.hasOwnProperty.call(resources, language) && resources[language] && resources[language].translation) {
    rebrandResource(resources[language].translation);
  }
}

InitI18next(window?.yt?.config_?.HL || navigator.language.replace(/(\-.*)/g, ''));

function InitI18next(lng) {
  i18n
    .init({
      lng,
      fallbackLng: 'en',
      resources,
      debug: false,
      interpolation: {
        escapeValue: false,
      }
    });
}
export default i18n;
