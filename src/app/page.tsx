import { Arena } from "@/components/arena/arena";
import { getDemoReplay } from "@/lib/replay/demo-match";

export default function Home() {
  // Built deterministically on the server; the client hydrates identically.
  const dto = getDemoReplay();
  return (
    <main className="min-h-dvh">
      <Arena dto={dto} />
    </main>
  );
}
