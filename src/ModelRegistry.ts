export interface HiveModelOption {
  id: string;
  label: string;
  provider: 'gemini' | 'claude' | 'gpt';
  size: 'small' | 'large';
  description: string;
  status: 'available' | 'coming_soon';
}

export const DEFAULT_MODEL_ID = 'gemini-flash-api';

export const HIVE_MODELS: HiveModelOption[] = [
  {
    id: 'gemini-flash-api',
    label: 'Gemini 2.5 Flash — API',
    provider: 'gemini',
    size: 'small',
    description: 'Hızlı · Direkt API bağlantısı',
    status: 'available',
  },
  {
    id: 'gemini-pro-api',
    label: 'Gemini 2.5 Pro — API',
    provider: 'gemini',
    size: 'large',
    description: 'Güçlü · Direkt API bağlantısı',
    status: 'available',
  },
  {
    id: 'gemini-flash-cli',
    label: 'Gemini 2.5 Flash — CLI',
    provider: 'gemini',
    size: 'small',
    description: 'Hızlı · Gemini CLI üzerinden',
    status: 'available',
  },
  {
    id: 'gemini-pro-cli',
    label: 'Gemini 2.5 Pro — CLI',
    provider: 'gemini',
    size: 'large',
    description: 'Güçlü · Gemini CLI üzerinden',
    status: 'available',
  },
];

export function getModelById(modelId: string): HiveModelOption | undefined {
  return HIVE_MODELS.find((m) => m.id === modelId);
}

export function getAvailableModels(): HiveModelOption[] {
  return HIVE_MODELS.filter((m) => m.status === 'available');
}