# NavisCopilot

NavisCopilot is a web app for customer service and sales agents. It has a React and TypeScript frontend in `app/` and a Supabase backend: Postgres with pgvector, Auth, Storage and Deno edge functions.

## Current state

- Sign-up and sign-in use Supabase Auth.
- Uploaded documents are split into chunks, embedded with the built-in `gte-small` model and searched by similarity. PDF extraction has not been tested on real files.
- The Transcription page turns microphone or shared audio into text with Groq (optional API key).
- AI chat replies and call summaries are simulated in the app. No language model writes them.
- Some screens still show sample data.
- Some features call edge functions that are not in this repository, including password reset, profile updates, API key management, and listing or deleting documents.

## Setup

You need Node.js 20 or newer, npm, Git and your own Supabase project.

```bash
git clone https://github.com/shashankn0/Navis_NP_1.0.git   # fork of shaan-m-patel/Navis_NP_1.0
cd Navis_NP_1.0
npm install
cd app
npm install
cp .env.example .env    # Windows: copy .env.example .env
```

Set `REACT_APP_SUPABASE_URL` and `REACT_APP_SUPABASE_ANON_KEY` in `app/.env`. The app will not start without them. Then run `npm start` and open `http://localhost:3000`.

The SQL in `Documentation/` does not create every table the app uses, so a new Supabase project needs more than these files. Database and function deployment steps are in [Documentation/DEPLOYMENT.md](Documentation/DEPLOYMENT.md).

## Commands

Run these in `app/`:

- `npm start`: development server
- `npm run test:ci`: tests with coverage
- `npm run build`: production build
- `npm run lint`: ESLint with `--fix`, so it edits files
- `npm run format`: Prettier

Edge function tests run from the repository root with Node 22.18 or newer. The commands are in [Documentation/DEPLOYMENT.md](Documentation/DEPLOYMENT.md).

## Layout

```
Navis_NP_1.0/
├── app/
│   ├── public/
│   └── src/
│       ├── components/
│       ├── contexts/
│       ├── hooks/
│       ├── pages/
│       ├── services/
│       └── store/
├── supabase/functions/
│   ├── _shared/
│   ├── upload-document/
│   ├── process-document/
│   └── retrieve-similar-chunks/
├── Backend/          scripts and notes
├── Documentation/    feature notes, SQL and deployment steps
└── vercel.json
```

## Contributing

Work on a feature branch, run the tests, and open a pull request. More detail on components is in [app/src/components/README.md](app/src/components/README.md), and on dark mode in [Documentation/DARK_MODE_README.md](Documentation/DARK_MODE_README.md).

## License

This project is proprietary and confidential. All rights reserved.

First commit: 6/21/25
