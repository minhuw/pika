/**
 * Legacy compatibility redirect for `MagpieSettingsSection` -> unified tenant `UnifiedProvidersSection`.
 * All tenant model provider configuration now lives in `vault:providers` (`/api/v1/settings/providers`).
 */
export {
	PROVIDERS_SETTINGS_KEY as MAGPIE_SETTINGS_KEY,
	UnifiedProvidersSection as MagpieSettingsSection,
	type UnifiedProvidersSectionProps as MagpieSettingsSectionProps,
} from "./settings/UnifiedProvidersSection";
