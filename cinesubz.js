import axios from "axios";

const BASE_URL = "https://api.laksidu.site";
const API_KEY = "lakiya_b24d76d7966620b471a99b0f13fe7b5e63e8254ec7c0e289d52c4b7495901b63";

const client = axios.create({
  baseURL: BASE_URL,
  timeout: 30000,
  headers: {
    "x-api-key": API_KEY,
  },
});

export async function searchCineSubzApi(query) {
  const { data } = await client.get("/cinesubz/search", {
    params: {
      q: query,
      query: query,
      api_key: API_KEY,
    },
  });
  return data;
}

export async function fetchCineSubzMovieApi(movieUrl) {
  const { data } = await client.get("/cinesubz/movie", {
    params: {
      url: movieUrl,
      api_key: API_KEY,
    },
  });
  return data;
}

export async function resolveCineSubzDownloadApi(dlUrl, quality = "") {
  const params = {
    url: dlUrl,
    api_key: API_KEY,
  };
  if (quality) params.quality = quality;

  try {
    const { data } = await client.get("/cinesubz/dl/v2", { params });
    return data;
  } catch {
    const { data } = await client.get("/cinesubz/dl", {
      params: { url: dlUrl, api_key: API_KEY },
    });
    return data;
  }
}