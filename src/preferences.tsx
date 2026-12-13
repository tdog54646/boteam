import type { Translate } from "./model.ts";
import React, { createContext, useContext, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";

import { defaultShortcuts, readShortcuts } from "./shortcuts";
import { isProfileImage } from "./profileImage";

import type { ShortcutId, Shortcuts } from "./shortcuts.ts";

import { isRecord } from "../shared/guards.mts";
import { readStoredObject } from "./storedValues.ts";

export type Profile = typeof defaultProfile;
type ChoiceValues = { [K in keyof typeof choices]: (typeof choices)[K][number] };
interface PreferencesData extends ChoiceValues {
  shortcuts: Shortcuts;
  profile: Profile;
}
interface PreferencesContext extends PreferencesData {
  appearance: string;
  fontScale: number;
  t: Translate;
  update: (key: keyof typeof choices, value: string) => void;
  setShortcut: (id: ShortcutId, value: string | null) => string | null;
  resetShortcuts: () => void;
  saveProfile: (profile: Partial<Profile>) => void;
}

const storageKey = "boteam.user-preferences.v1";
export const choices = {
  theme: ["system", "light", "dark"],
  fontSize: ["small", "standard", "large"],
  language: ["zh-CN", "en"],
} as const;
function isChoice<K extends keyof ChoiceValues>(key: K, value: unknown): value is ChoiceValues[K] {
  return choices[key].some(option => option === value);
}

export function preferenceLabels(t: Translate): Record<ChoiceValues[keyof ChoiceValues], string> {
  return {
    system: t("跟随系统", "System"),
    light: t("浅色", "Light"),
    dark: t("深色", "Dark"),
    small: t("小", "Small"),
    standard: t("标准", "Standard"),
    large: t("大", "Large"),
    "zh-CN": "简体中文",
    en: "English",
  };
}
const defaultProfile = { displayName: "", username: "user", avatar: "" };
const defaults: PreferencesData = { theme: "system", fontSize: "standard", language: "zh-CN", shortcuts: defaultShortcuts, profile: defaultProfile };
const fontScales: Record<ChoiceValues["fontSize"], number> = { small: 0.92, standard: 1, large: 1.15 };
const chinese = (zh: string) => zh;
const english = (zh: string, en?: string) => en ?? zh;
function missingProvider(): never {
  throw new Error("PreferencesProvider is missing");
}
const Preferences = createContext<PreferencesContext>({
  ...defaults,
  appearance: "light",
  fontScale: 1,
  t: chinese,
  update: missingProvider,
  setShortcut: missingProvider,
  resetShortcuts: missingProvider,
  saveProfile: missingProvider,
});

function readProfile(profile?: Partial<Profile>) {
  const displayName = typeof profile?.displayName === "string" ? profile.displayName.trim().slice(0, 60) : "";
  const username = typeof profile?.username === "string" ? profile.username.trim().replace(/^@+/, "").slice(0, 40) : "";
  const avatar = isProfileImage(profile?.avatar) ? profile.avatar : "";
  return { displayName, username: username || defaultProfile.username, avatar };
}

function readPreferences(): PreferencesData {
  const stored = readStoredObject(storageKey);
  function choice<K extends keyof ChoiceValues>(key: K): ChoiceValues[K] {
    const value = stored[key];
    return isChoice(key, value) ? value : defaults[key];
  }
  return {
    theme: choice("theme"),
    language: choice("language"),
    fontSize: choice("fontSize"),
    shortcuts: readShortcuts(isRecord(stored.shortcuts) ? stored.shortcuts : undefined),
    profile: readProfile(isRecord(stored.profile) ? stored.profile : undefined),
  };
}

const systemDark = () => window.matchMedia("(prefers-color-scheme: dark)").matches;
function subscribeSystem(callback: () => void) {
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  media.addEventListener("change", callback);
  return () => media.removeEventListener("change", callback);
}
export function PreferencesProvider({ children }: React.PropsWithChildren) {
  const [prefs, setPrefs] = useState(readPreferences);
  const dark = useSyncExternalStore(subscribeSystem, systemDark);
  const appearance = prefs.theme === "system" ? (dark ? "dark" : "light") : prefs.theme;
  const fontScale = fontScales[prefs.fontSize];
  const t = prefs.language === "en" ? english : chinese;
  useLayoutEffect(() => {
    const html = document.documentElement;
    html.lang = prefs.language;
    html.dataset.appearance = appearance;
    html.style.colorScheme = appearance;
    html.style.setProperty("--font-scale", String(fontScale));
  }, [prefs.language, appearance, fontScale]);
  useEffect(() => {
    const reload = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) setPrefs(readPreferences());
    };
    window.addEventListener("storage", reload);
    return () => window.removeEventListener("storage", reload);
  }, []);
  function persist(next: PreferencesData) {
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch {}
    setPrefs(next);
  }
  function update(key: keyof typeof choices, value: string) {
    if (isChoice(key, value)) persist({ ...readPreferences(), [key]: value });
  }
  function setShortcut(id: ShortcutId, value: string | null) {
    const next = readPreferences();
    const conflict = value && Object.entries(next.shortcuts).find(([other, key]) => other !== id && key === value);
    if (conflict) return conflict[0];
    persist({ ...next, shortcuts: { ...next.shortcuts, [id]: value } });
    return null;
  }
  function resetShortcuts() {
    persist({ ...readPreferences(), shortcuts: { ...defaultShortcuts } });
  }
  function saveProfile(profile: Partial<Profile>) {
    const stored = readPreferences();
    const next = { ...stored, profile: readProfile({ ...stored.profile, ...profile }) };
    localStorage.setItem(storageKey, JSON.stringify(next));
    setPrefs(next);
  }
  const profile = { ...prefs.profile, displayName: prefs.profile.displayName || t("用户", "User") };
  return <Preferences.Provider value={{ ...prefs, profile, appearance, fontScale, t, update, setShortcut, resetShortcuts, saveProfile }}>{children}</Preferences.Provider>;
}

export const usePreferences = () => useContext(Preferences);
export const useLanguage = () => usePreferences().t;
