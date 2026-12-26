import type { PluginCategory, PluginListing, PluginManifest, PluginSource, PluginText } from "../../shared/contracts/plugins.mts";

export type Language = "zh" | "en";
export function pluginText(value: PluginText, language: Language) {
  return typeof value === "string" ? value : value[language];
}

export interface PluginFilters {
  language: Language;
  query: string;
  tab: "all" | "installed" | "available";
  order: "featured" | "name";
  category?: PluginCategory;
  source?: PluginSource|"registry";
}

export function pluginInTab(entry: PluginListing, tab: PluginFilters["tab"]) {
  if (tab === "installed") return !!entry.install;
  return !entry.retired && (tab === "all" || !entry.install);
}

export function filterPlugins(entries: PluginListing[], {language, query, tab, order, category, source}: PluginFilters) {
  const words = query.trim().toLowerCase().split(/\s+/);
  const result = entries.filter(entry => {
    if (!pluginInTab(entry,tab)) return false;
    if ((source==="registry" ? !entry.source.startsWith("registry:") : source && source !== entry.source) || (category && category !== entry.category)) return false;
    const terms = [entry.id, entry.author, entry.release?.publisher,
      ...(entry.openWith??[]).map(ext=>"."+ext), ...[entry.name, entry.description].flatMap(text =>
      typeof text === "string" ? [text] : [text.zh, text.en])].join(" ").toLowerCase();
    return words.every(word => terms.includes(word));
  });
  if (order === "name") result.sort((a, b) => pluginText(a.name,language).localeCompare(pluginText(b.name,language),language));
  return result;
}

export function permissionChanges(before: PluginManifest, after: PluginManifest) {
  const ids = new Set([...before.capabilities, ...after.capabilities].map(item => item.id));
  return [...ids].map(id => {
    function level(manifest: PluginManifest) {
      const item = manifest.capabilities.find(item => item.id === id);
      return !item ? "none" : item.required ? "required" : "optional";
    }
    return {id, before:level(before), after:level(after)};
  }).filter(change => change.before !== change.after);
}
