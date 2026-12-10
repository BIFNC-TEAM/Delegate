import { headers } from "next/headers";
import { listPublicWorkbenchRepresentatives } from "@delegate/web-data";
import { resolveServiceUrl } from "@delegate/web-ui";
import { PublicPlaza } from "./public-plaza";

export const dynamic = "force-dynamic";
export const metadata = { title: "对外代理广场 · Delegate" };

export default async function PlazaPage() {
  const h = await headers();
  const dashboard = resolveServiceUrl(
    process.env.NEXT_PUBLIC_DASHBOARD_URL,
    "http://localhost:3001",
    {
      currentAppDefaultPort: 3002,
      currentHost: h.get("x-forwarded-host") ?? h.get("host"),
    },
  );
  const cards = await listPublicWorkbenchRepresentatives();
  return (
    <PublicPlaza
      cards={cards}
      dashboard={dashboard + "/dashboard?view=representatives"}
    />
  );
}
