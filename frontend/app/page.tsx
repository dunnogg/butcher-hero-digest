import { DigestDashboard } from "./digest-dashboard";
import { validDate } from "./digest-state";

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ date?: string | string[] }>;
}) {
  const { date } = await searchParams;
  return <DigestDashboard initialDate={validDate(date)} />;
}
