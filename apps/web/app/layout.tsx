import type { Metadata } from "next";
import { Toaster } from "sonner";
import { LiveProvider } from "@/components/live";
import { Sidebar } from "@/components/sidebar";
import { StatusBar } from "@/components/status-bar";
import { shellData } from "@/lib/shell";
import "./globals.css";

export const metadata: Metadata = { title: "Headhunter", description: "Personal headhunter dashboard" };
export const dynamic = "force-dynamic";

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const shell = await shellData();
  return (
    <html lang="en">
      <body className="antialiased">
        <LiveProvider>
          <div className="flex h-screen">
            <Sidebar inboxCount={shell.inboxCount} />
            <div className="flex min-w-0 flex-1 flex-col">
              <header className="flex h-12 shrink-0 items-center justify-end border-b border-zinc-200 bg-white px-5">
                <StatusBar paused={shell.paused} heartbeatAt={shell.heartbeatAt} dryRunEnv={shell.dryRunEnv} />
              </header>
              <main className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                {!shell.ok ? (
                  <div className="mb-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                    Database unavailable: {shell.error}. Run <code>pnpm db:up && pnpm db:migrate</code>.
                  </div>
                ) : null}
                {children}
              </main>
            </div>
          </div>
          <Toaster position="bottom-right" richColors />
        </LiveProvider>
      </body>
    </html>
  );
}
