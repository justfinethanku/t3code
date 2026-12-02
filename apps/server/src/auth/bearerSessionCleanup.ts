import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import { AuthSessionRepository } from "../persistence/AuthSessions.ts";
import { forkParked } from "../serverActivation.ts";

const EXPIRED_BEARER_SESSION_RETENTION = Duration.days(1);

export const pruneExpiredBearerSessions = Effect.fn("bearerSessionCleanup.pruneExpired")(
  function* () {
    const sessions = yield* AuthSessionRepository;
    const now = yield* DateTime.now;
    yield* sessions.pruneExpiredBearerSessions(
      DateTime.subtractDuration(now, EXPIRED_BEARER_SESSION_RETENTION),
    );
  },
);

export const layer = Layer.effectDiscard(
  forkParked(
    pruneExpiredBearerSessions().pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to prune expired bearer sessions", { cause }),
      ),
      Effect.repeat(Schedule.spaced(Duration.hours(1))),
    ),
  ),
);
