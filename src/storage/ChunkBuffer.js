// Simple in-memory buffer if we want to do any pre-processing, 
// though for this extension we just pipe directly to IDB.
// Keeping this file to match the architectural blueprint structure.
export class ChunkBuffer {
  constructor() {
    this.buffer = [];
  }
  
  push(chunk) {
    this.buffer.push(chunk);
  }
  
  flush() {
    const chunks = [...this.buffer];
    this.buffer = [];
    return chunks;
  }
  
  clear() {
    this.buffer = [];
  }
}
