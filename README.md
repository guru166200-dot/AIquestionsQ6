# 🏛️ ExamVault Advanced — AI Question Generator & Notion Sync Bot

An advanced, production-grade AI-powered Telegram Bot engineered for competitive exam aspirants (**TNPSC, SSC, RRB, Banking, and JE**). Features multi-provider AI question generation, automated hierarchical Notion indexing, live quiz interfaces, and dedicated **100% Tamil Medium support for TNPSC** candidates.

---

## 🌟 Key Features

### 1. 🔴 TNPSC Tamil Medium Mode (தமிழ் வழி)
* **100% Authentic Tamil Output:** Questions, 4 options (A, B, C, D), detailed explanations (விரிவான விளக்கம்), and mnemonics/shortcuts (நினைவுக் குறிப்புகள்) generated purely in Tamil.
* **Samacheer Kalvi Alignment:** Rooted in Tamil Nadu State Board textbooks (Std 6 to 12) and current TNPSC Group 1, 2/2A, and 4 syllabi.
* **Specialized Syllabus Coverage:**
  * 📜 *பொதுத் தமிழ் (General Tamil - இலக்கியம், இலக்கணம், உரைநடை)*
  * 🏛️ *தமிழ்நாட்டின் வரலாறு & பண்பாடு (Unit 8 - திருக்குறள், சங்க காலம், திராவிட இயக்கம்)*
  * 🌾 *தமிழகத்தின் வளர்ச்சி நிர்வாகம் (Unit 9)*
  * 🇮🇳 *இந்திய தேசிய இயக்கம் (INM) & இந்திய வரலாறு*
  * 📜 *இந்திய அரசியலமைப்பு (Polity)*
  * 🧮 *திறனறிவும் மனக்கணக்கும் (Aptitude & Mental Ability)*
  * 📰 *நடப்பு நிகழ்வுகள் (Current Affairs)*
* **Custom Medium Toggle:** Switch between `🔴 தமிழ் வழி (Tamil Medium)` and `🔵 English Medium` seamlessly from `⚙️ Settings` or on exam selection.
* **Targeted Exclusivity:** TNPSC questions adapt to the candidate's chosen medium, while SSC, RRB, Bank, and JE remain in English standard.

### 2. ⚡ Multi-Model AI Engine with Automatic Failover
* **Google Gemini (2.5 & 3.5 Series):** Primary high-speed reasoning model (`gemini-3.5-flash-lite`, `gemini-3.5-flash`, `gemini-2.5-flash`).
* **Groq Cloud:** Ultra-fast inference fallback (`qwen/qwen3.8-27b`, `openai/gpt-oss-120b`).
* **OpenRouter:** Free multi-model fallback (`google/gemma-2-9b-it:free`, `qwen/qwen-2.5-72b-instruct:free`).
* **OpenAI ChatGPT:** High-accuracy fallback (`gpt-4o-mini`, `gpt-4o`).
* **Self-Healing Token Quotas:** If any AI model is throttled or rate-limited, the bot automatically fails over to the next provider without failing the user request.

### 3. 📂 Automated Notion Database Hierarchy
Automatically indexes generated questions in a clean 4-tier Notion hierarchy:
```
Notion Parent Page / Database
 └── 🏛️ Exam (e.g., TNPSC / SSC CGL)
      └── 📚 Subject (e.g., தமிழ்நாட்டின் வரலாறு - Unit 8)
           └── 📝 Topic (e.g., திருக்குறள் - வாழ்வியல் நெறிகள்)
                └── ❓ Question Blocks (Text, Options, Answer Toggle, Detailed Explanation)
```

### 4. 🎯 Diverse Practice Modes
* **📝 Take Test:** Generate customized quizzes (5 to 50 questions) by exam, subject, and topic.
* **⚡ Quick Practice:** Generate 5 instant questions on random or chosen subjects in one tap.
* **📋 Full Mock Exam:** Timed full-length mock tests following official exam patterns, section weights, and negative marking.
* **📖 Paste Notes (`/paster`):** Paste any study material, PDF text, or notes; AI instantly extracts authentic exam-standard MCQs from it.
* **⏰ Scheduled Tests:** Schedule tests the night before; the bot automatically generates and sends them at the scheduled time.
* **🔖 Bookmarks & Performance Analytics:** Bookmark tricky questions and view detailed accuracy analytics by exam and subject.

---

## 🛠️ Prerequisites

* **Node.js**: v18.0.0 or higher
* **npm**: v9.0.0 or higher
* **Telegram Account**: To create and interact with your bot via [@BotFather](https://t.me/BotFather)
* **Notion Account & Integration**: For database synchronization

---

## 🚀 Quick Start Guide

### Step 1: Clone the Repository
```bash
git clone https://github.com/guru166200-dot/AIquestionsQ6.git
cd AIquestionsQ6
```

### Step 2: Install Dependencies
```bash
npm install
```

### Step 3: Configure Environment Variables
Create a `.env` file in the project root:
```bash
cp .env.template .env
```
Open `.env` and fill in your keys:
```env
# Telegram Bot Token (from @BotFather)
TELEGRAM_BOT_TOKEN=8713560980:AAFbNt-weP3PuGKI97UQ0oTUSVbnbq74LNo

# Notion Integration Credentials
NOTION_API_KEY=ntn_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
NOTION_PARENT_DB=40058a783df780a9b993fb3e964d86f6

# AI Providers (At least one required; multiple recommended for failover)
GEMINI_API_KEY=AIzaSyxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
GROQ_API_KEY=gsk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
OPENROUTER_API_KEY=sk-or-v1-xxxxxxxxxxxxxxxxxxxxxxxx
OPENAI_API_KEY=sk-proj-xxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# Web Server Port
PORT=10000
```

---

## 🔗 Notion Integration Setup

To allow the bot to create and sync questions directly to your Notion workspace:

1. Visit [notion.so/my-integrations](https://www.notion.so/my-integrations) and create an integration (e.g., **`TNPSC TAMIL`**).
2. Copy the **Internal Integration Secret** (`ntn_...`) and place it in `NOTION_API_KEY`.
3. Open your Notion page where questions should be stored (e.g., `https://notion.so/TNPSC-40058a783df780a9b993fb3e964d86f6`).
4. Copy the 32-character ID from the URL (`40058a783df780a9b993fb3e964d86f6`) and place it in `NOTION_PARENT_DB`.
5. **CRITICAL STEP — Grant Access:**
   * Open the Notion page in your browser.
   * Click the top-right **`...` (Options)** menu ➡️ **Connect to** (or **Connections**).
   * Select your integration name (**`TNPSC TAMIL`**) and click **Confirm**.

---

## 📱 Running the Bot

### Normal Execution (Development)
```bash
node telegram_advanced_bot.js
```

### Running as a Background Daemon (Production with PM2)
```bash
npm install -g pm2
pm2 start telegram_advanced_bot.js --name examvault-bot
pm2 save
pm2 startup
```

### Running with Docker Compose
```bash
docker-compose up -d --build
```

The bot will print:
```text
👥 Loaded users.
🤖 ExamVault Advanced Bot is running...
⏰ Monitoring for scheduled tests...
🌐 Health & Web Dashboard server listening on port 10000
```

---

## 📖 How to Use on Telegram

1. Open your Telegram bot (e.g., `@AI_TNPSC_EXAM_TAMIL_bot`) and click **`/start`**.
2. **For TNPSC Candidates:**
   * Select **🏛️ TNPSC**.
   * Pick **`🔴 தமிழ் வழி (Tamil Medium)`** for 100% Tamil questions, options, and explanations.
   * Choose your subject from native Tamil buttons (e.g., `🏛️ தமிழ்நாட்டின் வரலாறு & பண்பாடு (Unit 8)`).
   * Enter your specific topic (e.g., `திருக்குறள்`, `நீதிக்கட்சி`, `வேலு நாச்சியார்`).
   * Select question count (e.g., `10 Questions`).
   * Solve the quiz interactively! Questions are simultaneously synced to Notion.
3. **Change Medium Anytime:**
   * Go to **`⚙️ Settings`** from the main menu.
   * Click **`🌐 TNPSC பயிற்று மொழி`** to toggle between **🔴 தமிழ் வழி** and **🔵 English**.
4. **Quick Practice:** Tap `⚡ Quick Practice` for instant 5-question speed tests.
5. **Study Notes to Questions:** Type `/paster`, send your notes, and let the AI generate targeted revision questions.

---

## 📂 Project Architecture

```
AIquestionsQ6/
├── telegram_advanced_bot.js   # Core engine: Telegram bot, AI handlers, Notion sync
├── user_mediums.json          # Persistent TNPSC medium choices (Tamil/English)
├── users.json                 # Registered user profiles
├── stats.json                 # Quiz performance analytics & test scores
├── bookmarks.json             # Saved user question bookmarks
├── token_stats.json           # Live AI token usage analytics
├── pinned_tokens.json         # Pinned dashboard message tracking
├── validate_env_keys.js       # Diagnostic validator for all API keys
├── Dockerfile                 # Container deployment specification
├── docker-compose.yml         # Container orchestration configuration
└── README.md                  # System instruction documentation
```

---

## 🛡️ License & Contributing

Developed for competitive examination preparation. Contributions, issue reports, and syllabus refinements are welcome!
