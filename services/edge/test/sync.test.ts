import { base, fetcher, login } from './client'
import { syncConformance } from './conformance/sync'

syncConformance(base, fetcher, login)
