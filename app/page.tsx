import { redirect } from "next/navigation";
import { currentSeason } from "@/lib/seasons";

// Evaluated per request so the target flips to the new season on opening day.
export const dynamic = "force-dynamic";

export default function Home() {
  redirect(`/${currentSeason()}`);
}
