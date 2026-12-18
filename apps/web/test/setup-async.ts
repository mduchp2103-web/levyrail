// One wait for every findBy*/waitFor of the web suite: up to 5 s instead of Testing Library's 1 s.
// On a busy CI runner the event loop can stall for more than a second; when it resumes, the timer
// of a 1 s wait fires before React's scheduled render, and a test that was only slow goes red
// (#1739, #1742, #1744, #1758, #1763, and policy-read-race on #1729). testTimeout stays 15 s
// (vite.config.ts), so a test that hangs still fails. A test that needs a shorter wait sets its
// own `timeout` on that call.
import { configure } from "@testing-library/react";

configure({ asyncUtilTimeout: 5_000 });
