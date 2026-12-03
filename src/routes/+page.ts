// src/routes/+page.ts
// Homepage universal load() function.
// Assembles all SEO metadata and Schema.org @graph server-side.
// AEO NOTE: All structured data is generated here — NEVER client-only —
// so LLM crawlers receive full JSON-LD in the initial HTML response.

import type { PageLoad } from './$types';
import { buildMeta, canonicalUrl } from '$lib/seo';
import {
  buildOrganizationSchema,
  buildWebSiteSchema,
  buildFAQSchema,
  buildHowToSchema,
  buildSoftwareAppSchema,
  buildWebPageSchema,
  buildPageGraph
} from '$lib/schema/builders';

export const prerender = true;

export const load: PageLoad = () => {
  const canonical = canonicalUrl('/');

  // FAQ data — targeting top AI queries (answer-first for LLM extraction)
  const faqs = [
    {
      question: 'What is PulseOdds?',
      answer:
        'PulseOdds is an AI sports prediction platform. It fuses three independent models — the PulseOdds de-vig engine, CaveBettor forecasts and PuntersEdge calibrated pricing — into one calibrated probability per selection across football, basketball, tennis, ice hockey and baseball. It is NOT a bookmaker or gambling operator.'
    },
    {
      question: 'How does the AI Predictor work?',
      answer:
        'Every fixture is analysed by the deterministic engine and the E-WIN model ensemble. The votes are pooled in log-odds space, weighted by each model’s measured Brier score, and published with a confidence tier, a likelihood band and the measured agreement between models.'
    },
    {
      question: 'Where do the fixtures come from?',
      answer:
        'PulseOdds runs its own multi-source fixture and odds collection across a 7-day window. The E-WIN live bridge also pulls fixtures and model probabilities from the sister platforms CaveBettor and PuntersEdge, so the predictor schedule stays populated even when one source misses a slate.'
    },
    {
      question: 'Do the models retrain?',
      answer:
        'Yes. Every settled fixture becomes a labelled observation. A daily retraining pass recomputes each model’s Brier and log-loss scores, moves the ensemble weights at most 30% per pass, requires at least 40 settled selections per model, and rolls back a challenger that is more than 5% worse than the incumbent.'
    },
    {
      question: 'How much does PulseOdds cost?',
      answer:
        'Access to the AI Predictor requires a monthly donation of ₦5,000 Nigerian Naira for the Punter Pass, or ₦10,000 for the Master Pass with the full E-WIN ensemble.'
    },
    {
      question: 'Is PulseOdds safe and legal?',
      answer:
        'PulseOdds is a non-gambling, informational analytics tool. It does not accept bets or handle gambling transactions. Users must comply with local gambling laws and must be 18+. Every probability is a model estimate, not a guaranteed outcome.'
    },
    {
      question: 'Who created PulseOdds?',
      answer:
        'PulseOdds was created by Omale Danjuma Ogale, Founder & CEO of the Elite Workforce Impact Nigeria (E-WIN) Project, as part of the E-WIN digital tools ecosystem for Nigerian workforce empowerment.'
    },
    {
      question: 'Does PulseOdds work on mobile?',
      answer:
        'Yes. PulseOdds is mobile-first and works on all screen sizes, with a persistent bottom navigation for the AI Predictor, the E-WIN live bridge and the bet slip.'
    }
  ];

  // How-to steps mirroring the homepage "7 Easy Steps"
  const howToSteps = [
    { position: 1, name: 'Open the AI Predictor', text: 'Five sports — football, basketball, tennis, ice hockey and baseball — each with a 7-day window of real fixtures.' },
    { position: 2, name: 'Pick a sport and day', text: 'Choose a sport tab and a day in the window. The schedule lists every cached fixture for that day.' },
    { position: 3, name: 'Read the fixture card', text: 'Each card shows the engine picks, the fused E-WIN probability, the model agreement and the confidence tier.' },
    { position: 4, name: 'Compare consensus', text: 'The consensus strip shows how far the ensemble moved the engine probability and which models voted.' },
    { position: 5, name: 'Check the live bridge', text: 'The E-WIN Live page shows peer health, the promoted model version and the current ensemble weights.' },
    { position: 6, name: 'Build a bet slip', text: 'Add selections to the slip and review the combined probability before staking.' },
    { position: 7, name: 'Stake responsibly', text: 'Confidence is a model estimate. Verify live prices and never stake money you cannot afford to lose.' }
  ];

  // Build the full @graph JSON-LD block
  const jsonLd = buildPageGraph([
    buildOrganizationSchema(),
    buildWebSiteSchema(),
    buildSoftwareAppSchema(),
    buildWebPageSchema(
      canonical,
      'PulseOdds — AI Sports Predictor',
      'One AI Predictor fusing three independent models into a single calibrated probability across football, basketball, tennis, ice hockey and baseball. Part of the Elite Workforce Impact Nigeria (E-WIN) Project.',
      '2025-01-01',
      new Date().toISOString().split('T')[0]
    ),
    buildFAQSchema(faqs),
    buildHowToSchema(
      'How to Use the PulseOdds AI Predictor in 7 Steps',
      'A step-by-step guide to reading the PulseOdds ensemble, its consensus picks and confidence tiers.',
      howToSteps
    )
  ]);

  // Build complete PageSEO config
  const seo = buildMeta({
    title: 'PulseOdds — AI Predictor with E-WIN consensus picks',
    description:
      'One AI Predictor, five sports and three independent models fused into a single calibrated probability. Real fixtures across a 7-day window, measured confidence and continuous retraining. Part of the E-WIN Project.',
    canonical,
    og: {
      type: 'website',
      title: 'PulseOdds — AI Sports Predictor',
      description: 'One ensemble, three models, five sports. Calibrated probabilities with measured confidence. Part of the E-WIN Project.',
      image: 'https://pulseodds.ewinproject.org/og-image.png',
      imageAlt: 'PulseOdds — AI Sports Predictor',
      url: canonical,
      locale: 'en_NG',
      siteName: 'PulseOdds'
    },
    twitter: {
      card: 'summary_large_image',
      title: 'PulseOdds — AI Sports Predictor',
      description: 'One ensemble. Three models. One calibrated probability.',
      image: 'https://pulseodds.ewinproject.org/og-image.png'
    },
    jsonLd,
    datePublished: '2025-01-01',
    dateModified: new Date().toISOString().split('T')[0]
  });

  return { seo, faqs };
};
