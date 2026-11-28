import {DatabaseSync} from 'node:sqlite';
import {migrate} from './migrations.js';
export function openDatabase(file:string){const database=new DatabaseSync(file);try{migrate(database);return database;}catch(error){try{database.close();}catch{}throw error;}}
