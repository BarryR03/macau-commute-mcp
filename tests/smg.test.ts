import { describe, expect, it } from "vitest";
import { SmgWeatherProvider } from "../src/providers/smg.js";

const SAMPLE_BRIEF_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ActualWeatherBrief>
  <System>
    <SysPubdate>2026-12-12 22:00</SysPubdate>
  </System>
  <Custom>
    <ValidFor>2026-12-12 22:00</ValidFor>
    <Temperature><MeasureUnit>°C</MeasureUnit><Type>3</Type><Value>21</Value></Temperature>
    <Humidity><MeasureUnit>%</MeasureUnit><Type>3</Type><Value>88</Value></Humidity>
    <WindSpeed><MeasureUnit>km/h</MeasureUnit><Type>3</Type><Value>16</Value><WindSpeedDescription>三級</WindSpeedDescription></WindSpeed>
    <WindDirection><MeasureUnit>°</MeasureUnit><Type>3</Type><Value>NE</Value><WindDescription>東北</WindDescription></WindDirection>
    <Icon><IconName>cb2.png</IconName><IconDescription>多雲有幾陣驟雨</IconDescription></Icon>
    <WeatherStatus>b2</WeatherStatus>
    <FeelsLikeDescription>清涼</FeelsLikeDescription>
  </Custom>
</ActualWeatherBrief>`;

const SAMPLE_FORECAST_XML = `<?xml version="1.0" encoding="UTF-8"?>
<SevenDaysForecast>
  <Custom>
    <WeatherForecast>
      <ValidFor>2026-12-12</ValidFor>
      <Temperature><Type>1</Type><Value>24</Value></Temperature>
      <Temperature><Type>2</Type><Value>18</Value></Temperature>
      <Humidity><Type>1</Type><Value>95</Value></Humidity>
      <Humidity><Type>2</Type><Value>70</Value></Humidity>
      <WeatherDescription>多雲，有幾陣驟雨。</WeatherDescription>
    </WeatherForecast>
  </Custom>
</SevenDaysForecast>`;

describe("SmgWeatherProvider", () => {
  it("parses SMG XML feeds and recommends umbrella when rain is reported", async () => {
    const provider = new SmgWeatherProvider({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("api.open-meteo.com")) {
          return new Response(JSON.stringify({ hourly: { time: [], precipitation: [], precipitation_probability: [] } }), { status: 200 });
        }
        if (url.includes("7daysforecast")) {
          return new Response(SAMPLE_FORECAST_XML, { status: 200 });
        }
        return new Response(SAMPLE_BRIEF_XML, { status: 200 });
      },
      nowFn: () => new Date("2026-12-12T14:30:00Z"),
    });

    const weather = await provider.getWeather("zh-tw");
    expect(weather.temperature_c).toBe(21);
    expect(weather.humidity_pct).toBe(88);
    expect(weather.wind_speed_kmh).toBe(16);
    expect(weather.weather_description).toBe("多雲有幾陣驟雨");
    expect(weather.feels_like).toBe("清涼");
    expect(weather.today_forecast?.min_temp_c).toBe(18);
    expect(weather.today_forecast?.max_temp_c).toBe(24);
    expect(weather.umbrella_needed).toBe("yes");
    expect(weather.advisories.some((a) => a.includes("雨傘") || a.includes("雨具"))).toBe(true);
  });

  it("degrades gracefully when 7-day forecast XML fails", async () => {
    const provider = new SmgWeatherProvider({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("api.open-meteo.com") || url.includes("7daysforecast")) {
          return new Response("Unavailable", { status: 503 });
        }
        return new Response(SAMPLE_BRIEF_XML, { status: 200 });
      },
    });

    const weather = await provider.getWeather("zh-tw");
    expect(weather.temperature_c).toBe(21);
    expect(weather.today_forecast).toBeNull();
    expect(weather.warnings.some((w) => w.includes("7-day forecast unavailable"))).toBe(true);
  });
});
