# Viewpoint Arena hosted demo: deployment plan

As of 2026-12-18. Shared doc: https://claude.ai/artifact/1RbQTbZtML7Pe8Faj5FG63

## Summary

We host a public demo of Viewpoint Arena on one small cloud server (about $8 a month), built from its own branch, with meeting transcription and card extraction done by cloud AI instead of on local hardware. The self-hosted product on `main` stays as it is: local-first, nothing leaves the machine. The demo is for showing the product to people, not for customer data.

It comfortably holds a review with 5–6 people on video, or 20+ people following the model without calls. Larger video meetings need a media server, planned as a later phase.

## Hosting

The demo runs the existing Docker Compose stack on one virtual server: a Hetzner Cloud CX32-class machine (4 vCPU, 8 GB RAM, about 20 TB traffic a month included). DigitalOcean or Linode at the same size would also work.

We chose one server over splitting across Vercel, PartyKit Cloud and Supabase Cloud. The app is more than a website: it runs the live room server, the Supabase services, the model converter, a TURN relay and the capture service. Keeping them together reuses the install script and nginx setup we already have, at a fraction of the rework.

- **No GPU needed.** Whisper and Ollama move to cloud APIs, so the box only routes requests.
- **A domain with HTTPS (Let's Encrypt).** Browsers only allow the microphone and camera over HTTPS.
- **The TURN relay stays on** so video calls work through corporate firewalls and mobile networks.
- **Access control on.** A front-door password or accounts, so a shared link is not an open room.

## Demo branch

The demo lives on its own branch, `demo/hosted`, kept as a thin layer over `main` so it rebases cleanly when `main` moves. It adds files rather than changing product code:

1. `docker-compose.demo.yml`: an override that drops the `ollama` and `whisper` services and slims `capture-service`.
2. `.env.demo.example`: the domain, the AI provider keys and `COMPOSE_PROFILES=turn` (no local capture).
3. `viewpoint.config.ts`: routes the capture jobs to the cloud providers below.
4. Optional: a "Demo" banner and a seeded sample review, so visitors don't land on an empty lobby.

## AI processing of meeting transcripts

The app already picks an AI provider per job (`lib/ai/router.ts`), and the extraction route already supports Anthropic and OpenAI. So connecting cloud AI is mostly configuration plus tuning, not new plumbing.

| Job | What it does | Provider |
| --- | --- | --- |
| Transcribe | Short audio clips from each participant become text | OpenAI transcription API (Groq's Whisper as a cheaper, faster option) |
| Extract cards | Transcript becomes risk, rationale and action cards | Anthropic, Claude Sonnet 5.5 |
| Minutes | A summary of each meeting | Anthropic, same as extraction |

Work needed:

- Route the three jobs to these providers through config and environment keys, and check the admin console shows it.
- Run a real 10–15 minute meeting end to end. The extraction prompt was tuned for the local `qwen2.5:7b` model, so it and the card parser may need adjusting.
- Guard costs: spend limits on each API key, and a rate limit on capture endpoints per room.
- Tell visitors in the UI that the demo sends audio and transcripts to OpenAI and Anthropic. The self-hosted product promises that nothing leaves the machine, so this difference must be stated.

## Capacity and the move to a media server

Video calls set the meeting size limit, not the server. Today each participant connects directly to every other one (peer-to-peer mesh), so every laptop sends its camera once per person and decodes every incoming video while also rendering the 3D model.

| Meeting type | People per meeting | What runs out first |
| --- | --- | --- |
| Video on | 5–6 | Participants' laptops and upload speed |
| Audio only | 8–10 | Participants' upload speed |
| Model review, no calls | 20+ | Nothing at this scale; sync traffic is tiny |

The server carries room sync, the API, the database and the TURN relay for people behind strict networks. A fully relayed 6-person video meeting is about 30 Mbps, which the box handles.

**Later phase: a media server (SFU).** Larger meetings will need it, and we plan to do it. Each person sends their video once to a media server, such as LiveKit (self-hosted or LiveKit Cloud), which forwards it to the others. That takes video meetings to 20–50 people. It replaces the call layer in `lib/useWebRTC.ts`, so it is its own project, and it needs a larger server or LiveKit Cloud.

## Steps

1. Create `demo/hosted` and add the Compose override and the environment example.
2. Route the capture jobs to the cloud providers and test locally with Ollama and Whisper switched off.
3. Set up the server, domain and HTTPS, then deploy with the install script.
4. Hold a test meeting with 2–3 people, then tune the extraction prompt, cost limits and rate limits.
5. Share the demo link.
6. Later phase: replace peer-to-peer calls with a media server for bigger meetings.

## Costs and open decisions

| Item | Cost |
| --- | --- |
| Server (Hetzner CX32 class) | About $8 a month |
| Domain | About $10–15 a year |
| AI APIs (transcription, cards, minutes) | Pay per use, capped by a monthly spend limit per key |

Open decisions:

- [ ] What monthly spend limit to set on the AI keys.
- [ ] Which domain the demo runs on.
- [ ] Front-door password or individual accounts for visitors.
- [ ] When to start the media server phase, and whether to self-host it or use LiveKit Cloud.
