# Navis MVP Frontend

This is the frontend application for the Navis MVP - a customer service and sales app with call screens, tickets, document search and real-time transcription. AI chat replies and call summaries are simulated.

## Tech Stack

- **React 18+** with TypeScript
- **Redux Toolkit** for state management
- **Tailwind CSS** for styling
- **ESLint & Prettier** for code quality
- **Husky** for git hooks

## Project Structure

- `src/components`: Reusable UI components
- `src/pages`: Route-level components for main app sections
- `src/store`: Redux state management
- `src/hooks`: Custom React hooks
- `src/services`: API/data access logic
- `src/styles`: Tailwind and global styles
- `src/utils`: Helper utilities

## Getting Started

Run these in `app/`. Set `REACT_APP_SUPABASE_URL` and `REACT_APP_SUPABASE_ANON_KEY` first ([.env.example](.env.example)).

- `npm install`: install dependencies
- `npm start`: development server at http://localhost:3000
- `npm test`: tests in watch mode
- `npm run build`: production build in `build/`

## New Features

### Real-time Transcription

A new page has been added at `/transcription` to provide real-time speech-to-text transcription from both the user's microphone and screen/tab share audio.

- **Microphone Transcription**: Captures audio from the user's default microphone.
- **Screen Share Transcription**: Captures audio from a shared browser tab or window.
- **Live Updates**: The transcript is updated in real-time as audio is processed.
- **API Configuration**: Requires a Groq API key, which can be set via the `REACT_APP_GROQ_API_KEY` environment variable or entered manually on the page.
