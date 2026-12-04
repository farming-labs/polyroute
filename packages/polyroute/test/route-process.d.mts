export function createRouteProcess(options?: { preload?: string }): {
  load(file: string): Promise<unknown>;
  close(): Promise<void>;
};
