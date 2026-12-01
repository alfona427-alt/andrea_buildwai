# Top Tech News

Live Hacker News top stories, updated every 60 seconds.

## What it does
- Shows the top 5 stories from Hacker News
- Each story: title (clickable), points, comment count, and how long ago it was posted
- The story with the most comments is highlighted in red
- Updates every 60 seconds, pauses when the tab is hidden
- Shows an error message if the API doesn't respond

## Architecture
Browser (GitHub Pages) → Supabase Edge Function (`live-data`) → Hacker News Firebase API

The Edge Function reads the API address from the Supabase secret `API_URL`.
It fetches the top story IDs, then fetches details for the first 5, and returns only:
title, url, points, comments, postedAgo.

## Files
- `index.html` — page structure and favicon
- `style.css` — red and white styling
- `config.js` — Edge Function URL (placeholder until step 8)
- `app.js` — fetch, render, timer, error handling