# Tesserix Home

The Tesserix company site: public marketing pages, the contact and waitlist forms, and the SendGrid event webhook. Built with Next.js 16, React 19, and Tailwind CSS. It has no sign-in; operators use the staff console (`apps/console`).

## Features

- **Marketing Pages**: Public-facing marketing, product and legal pages (content from the CMS, with a bundled fallback)
- **Contact and waitlist**: `/api/contact`, `/api/waitlist`, `/webhooks/sendgrid`
- **Design System**: Uses @tesserix/web
- **Animations**: Framer Motion
- **E2E Testing**: Playwright test suite

## App Structure

```unknown
app/
├── (marketing)/       # Public marketing pages
├── api/               # contact, waitlist, analytics-config, revalidate, health
├── webhooks/sendgrid/ # SendGrid event webhook
├── layout.tsx         # Root layout
├── globals.css        # Global styles
├── error.tsx          # Error boundary
├── not-found.tsx      # 404 page
├── robots.ts          # robots.txt generation
└── sitemap.ts         # sitemap.xml generation
```

## Environment Variables

See `.env.example` (site origin, CMS, PostHog, Tesserix database, SendGrid webhook key).

## Getting Started

```bash
# Install dependencies
npm install

# Run development server (port 3002)
npm run dev

# Build for production
npm run build

# Run E2E tests
npm run test:e2e
```

## License

Proprietary - Tesserix
