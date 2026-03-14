# Use Node.js 18 or 20 for stability
FROM node:20-slim

# Install system dependencies for pdf-parse if needed
RUN apt-get update && apt-get install -y \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

# Set working directory
WORKDIR /app

# Copy package files first for better caching
COPY package*.json ./

# Install dependencies
RUN npm install --production

# Copy the rest of the application code
COPY . .

# Expose the port (Hugging Face expects traffic on 7860 by default, 
# but we can set PORT env var or use 3001)
EXPOSE 3001

# Start the application
CMD ["node", "src/server.js"]
