# Diabetes Analyzer Setup Guide

This guide explains how to run your own instance of Diabetes Analyzer.

## 1. Prerequisites

- Node.js 18+ (recommended: latest LTS)
- npm 9+
- A Supabase project
- An OpenWeather API key (optional but recommended for weather features)

## 2. Install Dependencies

From the project root:

```bash
npm install
```

## 3. Create Environment File

Create a `.env` file in the project root with the following values:

```env
VITE_SUPABASE_URL=https://your-project-ref.supabase.co
VITE_SUPABASE_ANON_KEY=your_supabase_anon_key
VITE_OPENWEATHER_API_KEY=your_openweather_api_key
```

## 4. Where to Get Supabase Values

In Supabase dashboard:
- Go to `Project Settings` -> `API`
- Copy:
  - `Project URL` -> `VITE_SUPABASE_URL`
  - `anon public` key -> `VITE_SUPABASE_ANON_KEY`

## 5. Run the App

Development mode:

```bash
npm run dev
```

Production build:

```bash
npm run build
npm run preview
```

## 6. Verification Checklist

- App starts without environment errors.
- Data-related screens load without Supabase configuration warnings.
- Weather-related features work when `VITE_OPENWEATHER_API_KEY` is present.

## 7. Security Notes

- `.env` is gitignored in this repository.
- Never commit secrets or service-role keys.
- Use only the Supabase anon key in frontend code.
