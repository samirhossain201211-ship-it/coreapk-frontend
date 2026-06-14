# =============================================================
# CoreApk Build Engine — Dockerfile
# Base: Ubuntu 22.04 LTS (Jammy)
# Installs: OpenJDK 17, Android SDK, Gradle, Node.js 20
# Target: Render.com Docker deployment
# =============================================================

FROM ubuntu:22.04

# ─── Prevent interactive prompts during package install ───
ENV DEBIAN_FRONTEND=noninteractive
ENV TZ=Asia/Dhaka

# =============================================================
# 1. SYSTEM PACKAGES — build tools, curl, unzip, git, etc.
# =============================================================
RUN apt-get update -y && \
    apt-get install -y --no-install-recommends \
      curl \
      wget \
      unzip \
      zip \
      git \
      ca-certificates \
      gnupg \
      lsb-release \
      software-properties-common \
      build-essential \
      lib32stdc++6 \
      lib32z1 \
      libncurses5 \
      libc6-i386 \
      tzdata \
      && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# =============================================================
# 2. INSTALL OPENJDK 17 (Required by Android SDK & Gradle)
# =============================================================
RUN apt-get update -y && \
    apt-get install -y --no-install-recommends openjdk-17-jdk-headless && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

ENV JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64
ENV PATH="${JAVA_HOME}/bin:${PATH}"

# Verify Java
RUN java -version && javac -version

# =============================================================
# 3. INSTALL NODE.JS 20 LTS (via NodeSource)
# =============================================================
RUN curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && \
    apt-get install -y --no-install-recommends nodejs && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# Verify Node
RUN node -v && npm -v

# =============================================================
# 4. ANDROID SDK — Command Line Tools
# =============================================================
ENV ANDROID_HOME=/opt/android-sdk
ENV ANDROID_SDK_ROOT=/opt/android-sdk
ENV PATH="${ANDROID_HOME}/cmdline-tools/latest/bin:${ANDROID_HOME}/platform-tools:${ANDROID_HOME}/tools:${ANDROID_HOME}/tools/bin:${PATH}"

# Download Android Command Line Tools (version 11076708 = latest stable as of 2024)
RUN mkdir -p "${ANDROID_HOME}/cmdline-tools" && \
    wget -q "https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip" \
         -O /tmp/cmdline-tools.zip && \
    unzip -q /tmp/cmdline-tools.zip -d /tmp/cmdline-tools-extract && \
    mv /tmp/cmdline-tools-extract/cmdline-tools "${ANDROID_HOME}/cmdline-tools/latest" && \
    rm -rf /tmp/cmdline-tools.zip /tmp/cmdline-tools-extract

# Verify sdkmanager
RUN sdkmanager --version

# =============================================================
# 5. ACCEPT ALL ANDROID SDK LICENSES (Non-interactive)
# =============================================================
RUN yes | sdkmanager --licenses > /dev/null 2>&1 || true

# =============================================================
# 6. INSTALL REQUIRED ANDROID SDK COMPONENTS
#    - platform-tools (adb, fastboot)
#    - build-tools 34.0.0 (aapt2, dx, apksigner)
#    - platforms android-34 (compile SDK)
# =============================================================
RUN sdkmanager --update && \
    sdkmanager \
      "platform-tools" \
      "build-tools;34.0.0" \
      "platforms;android-34" && \
    yes | sdkmanager --licenses > /dev/null 2>&1 || true

# Verify build tools
RUN ls "${ANDROID_HOME}/build-tools/"
RUN ls "${ANDROID_HOME}/platforms/"

# =============================================================
# 7. INSTALL GRADLE 8.7 (Standalone, for the base template)
#    The android_template project also ships its own gradlew,
#    but we install a system Gradle as fallback.
# =============================================================
ENV GRADLE_VERSION=8.7
ENV GRADLE_HOME=/opt/gradle-${GRADLE_VERSION}
ENV PATH="${GRADLE_HOME}/bin:${PATH}"

RUN wget -q "https://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip" \
         -O /tmp/gradle.zip && \
    unzip -q /tmp/gradle.zip -d /opt && \
    rm /tmp/gradle.zip && \
    gradle --version

# =============================================================
# 8. PRE-WARM GRADLE WRAPPER DAEMON
#    Downloading dependencies at build time = faster runtime builds
# =============================================================
# (Will be triggered by the first gradlew run inside the template)

# =============================================================
# 9. SET WORKING DIRECTORY & COPY PROJECT FILES
# =============================================================
WORKDIR /app

# Copy package.json and package-lock.json first (layer cache optimization)
COPY package.json ./
RUN npm ci --only=production

# Copy the rest of the application
COPY . .

# =============================================================
# 10. ANDROID TEMPLATE PROJECT SETUP
#     The android_template/ directory must exist in the repo.
#     Make gradlew executable.
# =============================================================
RUN if [ -f /app/android_template/gradlew ]; then \
      chmod +x /app/android_template/gradlew; \
      echo "gradlew made executable."; \
    else \
      echo "WARNING: android_template/gradlew not found!"; \
    fi

# Pre-warm Gradle cache by running a no-op task on the template
# This downloads dependencies so runtime builds are much faster.
RUN if [ -f /app/android_template/gradlew ]; then \
      cd /app/android_template && \
      ./gradlew --no-daemon --version || true; \
    fi

# =============================================================
# 11. ENSURE REQUIRED RUNTIME DIRECTORIES EXIST
# =============================================================
RUN mkdir -p /app/workspaces /app/downloads

# =============================================================
# 12. ENVIRONMENT VARIABLES FOR RUNTIME
# =============================================================
ENV NODE_ENV=production
ENV PORT=3000
ENV ANDROID_HOME=/opt/android-sdk
ENV ANDROID_SDK_ROOT=/opt/android-sdk
ENV JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64

# =============================================================
# 13. EXPOSE PORT & HEALTH CHECK
# =============================================================
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
  CMD curl -f http://localhost:3000/health || exit 1

# =============================================================
# 14. STARTUP COMMAND
# =============================================================
CMD ["node", "server.js"]
