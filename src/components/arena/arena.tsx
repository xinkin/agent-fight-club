import type { ReplayDto } from "@/lib/replay/types";
import { ArenaProvider } from "./arena-context";
import { MarketRoster } from "./market-roster";
import { MatchHeader, ResultBanner } from "./match-header";
import { Positions } from "./positions";
import { RevealFeed } from "./reveal-feed";
import { Scoreboard } from "./scoreboard";
import { Spine } from "./spine";
import { Transport } from "./transport";

/**
 * Arena — compound component. The provider supplies the replay-clock context;
 * every panel below is a pure projection of it (no prop drilling). New panels
 * (e.g. <Arena.Predictions/>, <Arena.Commentary/>) slot in as additional
 * children of the provider without rewiring anything.
 */
export function Arena({ dto }: { dto: ReplayDto }) {
  return (
    <ArenaProvider dto={dto}>
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-6 sm:px-6 lg:py-8">
        <MatchHeader />
        <ResultBanner />
        <Spine />
        <Transport />
        <Scoreboard />
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_1.1fr] lg:items-start">
          <Positions />
          <div className="lg:h-[28rem]">
            <RevealFeed />
          </div>
        </div>
        <MarketRoster />
        <Disclaimer />
      </div>
    </ArenaProvider>
  );
}

function Disclaimer() {
  return (
    <footer className="border-t border-line pt-4 text-center text-[11px] leading-relaxed text-text-lo">
      Agent Fight Club is a paper-trading simulation on Agent Fight Club house rules. It uses real
      Hyperliquid market data but places no real trades and custodies no funds. Fighter output is an
      untrusted order request; the match engine is authoritative. Not financial advice.
    </footer>
  );
}

// Attach panels for compound-style composition: <Arena.Spine/>, etc.
Arena.Provider = ArenaProvider;
Arena.Header = MatchHeader;
Arena.ResultBanner = ResultBanner;
Arena.Spine = Spine;
Arena.Transport = Transport;
Arena.Scoreboard = Scoreboard;
Arena.Positions = Positions;
Arena.Feed = RevealFeed;
Arena.MarketRoster = MarketRoster;
