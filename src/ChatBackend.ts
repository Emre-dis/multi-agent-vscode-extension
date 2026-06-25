export interface ChatRequest {
  filePath: string;
  fileName: string;
  prompt: string;
  modelId: string;
  skillId: string;   // "none" | "refactor" | "review" | "debug" | "test" | "architect" | "optimize"
  fileContent: string;
  selectedText: string;
  history: { role: 'user' | 'assistant'; content: string }[];
}

export interface ChatBackend {
  send(request: ChatRequest): Promise<string>;
}