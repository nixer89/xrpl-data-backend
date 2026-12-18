/**
 * Map which can hold more entries than node.js allows for a single object or a single Map.
 *
 * V8 limits a plain object to 2^23 (~8.3 million) properties and a Map to 2^24 (~16.7 million) entries.
 * Above that it throws a RangeError ("Too many properties to enumerate" / "Map maximum size exceeded").
 * The XRP Ledger has more accounts than that, so the entries are spread over several Maps here.
 */
export class LargeMap<K, V> {

    private maps: Map<K, V>[] = [new Map()];

    constructor(private maxEntriesPerMap: number = 8_000_000) { }

    public get size(): number {
      let size = 0;

      for(let i = 0; i < this.maps.length; i++) {
        size += this.maps[i].size;
      }

      return size;
    }

    public has(key: K): boolean {
      for(let i = 0; i < this.maps.length; i++) {
        if(this.maps[i].has(key)) {
          return true;
        }
      }

      return false;
    }

    public get(key: K): V {
      for(let i = 0; i < this.maps.length; i++) {
        if(this.maps[i].has(key)) {
          return this.maps[i].get(key);
        }
      }

      return undefined;
    }

    public set(key: K, value: V): this {
      //a known key stays in the Map it is already stored in
      for(let i = 0; i < this.maps.length; i++) {
        if(this.maps[i].has(key)) {
          this.maps[i].set(key, value);
          return this;
        }
      }

      let lastMap = this.maps[this.maps.length - 1];

      if(lastMap.size >= this.maxEntriesPerMap) {
        lastMap = new Map();
        this.maps.push(lastMap);
      }

      lastMap.set(key, value);

      return this;
    }

    public *values(): IterableIterator<V> {
      for(let i = 0; i < this.maps.length; i++) {
        yield* this.maps[i].values();
      }
    }

    public clear(): void {
      this.maps = [new Map()];
    }
}
