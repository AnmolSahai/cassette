export function startFakeMcpServer(options?: { port?: number }): Promise<{
  port: number;
  url: string;
  close: () => Promise<void>;
}>;
